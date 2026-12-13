import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";

// Bundle Monaco locally (no CDN) — the app must work offline.
(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
  getWorker: () => new EditorWorker(),
};
loader.config({ monaco });

monaco.editor.defineTheme("intellij-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "comment", foreground: "7A7E85", fontStyle: "italic" },
    { token: "keyword", foreground: "CF8E6D" },
    { token: "operator.sql", foreground: "CF8E6D" },
    { token: "predefined", foreground: "56A8F5" },
    { token: "string", foreground: "6AAB73" },
    // the base theme styles these SQL tokens specifically, which would win over the generic rules above
    { token: "string.sql", foreground: "6AAB73" },
    { token: "predefined.sql", foreground: "56A8F5" },
    { token: "number", foreground: "2AACB8" },
    { token: "type", foreground: "BCBEC4" },
    { token: "identifier.quote", foreground: "C77DBB" },
  ],
  colors: {
    "editor.background": "#1E1F22",
    "editor.foreground": "#BCBEC4",
    "editorLineNumber.foreground": "#4B5059",
    "editorLineNumber.activeForeground": "#A1A3AB",
    "editor.lineHighlightBackground": "#26282E",
    "editor.selectionBackground": "#214283",
    "editorGutter.background": "#1E1F22",
    "scrollbarSlider.background": "#4E515766",
    "scrollbarSlider.hoverBackground": "#5A5D6399",
    "editorOverviewRuler.border": "#00000000",
  },
});

monaco.editor.defineTheme("intellij-light", {
  base: "vs",
  inherit: true,
  rules: [
    { token: "comment", foreground: "8C8C8C", fontStyle: "italic" },
    { token: "keyword", foreground: "0033B3" },
    { token: "operator.sql", foreground: "0033B3" },
    { token: "predefined", foreground: "00627A" },
    { token: "string", foreground: "067D17" },
    { token: "string.sql", foreground: "067D17" },
    { token: "predefined.sql", foreground: "00627A" },
    { token: "number", foreground: "1750EB" },
    { token: "type", foreground: "000000" },
    { token: "identifier.quote", foreground: "871094" },
  ],
  colors: {
    "editor.background": "#FFFFFF",
    "editor.foreground": "#080808",
    "editorLineNumber.foreground": "#AEB3C2",
    "editorLineNumber.activeForeground": "#767A8A",
    "editor.lineHighlightBackground": "#F5F8FE",
    "editor.selectionBackground": "#A6D2FF",
    "editorGutter.background": "#FFFFFF",
    "scrollbarSlider.background": "#C9CCD680",
    "scrollbarSlider.hoverBackground": "#AEB3C2AA",
    "editorOverviewRuler.border": "#00000000",
  },
});

/** Monaco language id for SQL editors (MySQL dialect covers MariaDB). */
export const SQL_LANGUAGE = "mysql";

export { monaco };
