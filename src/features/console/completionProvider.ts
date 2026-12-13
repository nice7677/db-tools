// One completion provider for the SQL language, shared by every console. Monaco providers are global per
// language, so each console only registers its model here; a model without a context gets no suggestions.
import { ensureSchemaColumns, ensureSchemas, schemaKey, useMeta } from "../../meta";
import { monaco, SQL_LANGUAGE } from "../../monacoSetup";
import { quoteIdent, quoteIdentIfNeeded } from "../../lib/sql/quote";
import { useStore } from "../../store";
import { complete, type CompletionSource, type Suggestion } from "./completion";

export interface ConsoleContext {
  dsId: string;
  /** the console's current schema (changes with the dropdown and `USE`) */
  schema(): string | null;
}

const contexts = new Map<string, ConsoleContext>();
let registered = false;

/** Metadata is cached; when it is not there yet, wait for it only this long — typing is never held up. */
const META_WAIT_MS = 1200;
const settle = (p: Promise<unknown>) => Promise.race([p.catch(() => undefined), new Promise((r) => setTimeout(r, META_WAIT_MS))]);

const KIND: Record<Suggestion["kind"], monaco.languages.CompletionItemKind> = {
  column: monaco.languages.CompletionItemKind.Field,
  table: monaco.languages.CompletionItemKind.Struct,
  view: monaco.languages.CompletionItemKind.Interface,
  schema: monaco.languages.CompletionItemKind.Module,
  keyword: monaco.languages.CompletionItemKind.Keyword,
  function: monaco.languages.CompletionItemKind.Function,
};

function register() {
  if (registered) return;
  registered = true;
  monaco.languages.registerCompletionItemProvider(SQL_LANGUAGE, {
    triggerCharacters: [".", "`"],
    async provideCompletionItems(model, position) {
      const ctx = contexts.get(model.uri.toString());
      if (!ctx) return { suggestions: [] };
      const { dsId } = ctx;
      const connected = useStore.getState().connections[dsId]?.status === "connected";
      const source = (): CompletionSource => {
        const meta = useMeta.getState();
        return {
          schema: ctx.schema(),
          schemas: (meta.schemas[dsId] ?? []).map((s) => s.name),
          tablesOf: (schema) => meta.columns[schemaKey(dsId, schema)],
        };
      };
      const text = model.getValue();
      const offset = model.getOffsetAt(position);
      let res = complete(text, offset, source());
      if (connected) {
        if (!useMeta.getState().schemas[dsId]) void ensureSchemas(dsId).catch(() => undefined);
        if (res.missing.length) {
          await settle(Promise.all(res.missing.map((s) => ensureSchemaColumns(dsId, s))));
          if (model.isDisposed()) return { suggestions: [] };
          res = complete(text, offset, source());
        }
      }
      const start = model.getPositionAt(res.from);
      // an auto-closed backtick after the caret belongs to the name being replaced
      const closing = res.quoted && model.getValueInRange(new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column + 1)) === "`";
      const range = new monaco.Range(start.lineNumber, start.column, position.lineNumber, position.column + (closing ? 1 : 0));
      const suggestions = res.suggestions.map((s, i): monaco.languages.CompletionItem => {
        const isName = s.kind === "column" || s.kind === "table" || s.kind === "view" || s.kind === "schema";
        const item: monaco.languages.CompletionItem = {
          label: s.detail ? { label: s.label, description: s.detail } : s.label,
          kind: KIND[s.kind],
          insertText: isName ? (res.quoted ? quoteIdent(s.label) : quoteIdentIfNeeded(s.label)) : s.label,
          filterText: res.quoted ? "`" + s.label : s.label,
          // by rank, then in the order given (columns in table order, keywords most useful first)
          sortText: `${s.rank}${String(i).padStart(6, "0")}`,
          range,
        };
        if (s.kind === "function") {
          item.insertText = `${s.label}($0)`;
          item.insertTextRules = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
        }
        return item;
      });
      return { suggestions };
    },
  });
}

/** Gives a console's model its completion context; call the returned function when the model goes away. */
export function attachCompletion(model: monaco.editor.ITextModel, ctx: ConsoleContext): () => void {
  register();
  const key = model.uri.toString();
  contexts.set(key, ctx);
  return () => { if (contexts.get(key) === ctx) contexts.delete(key); };
}
