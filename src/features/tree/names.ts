// SQL text the tree hands out: the initial statement of a console and "Copy Qualified Name".
// Identifier quoting is the shared `quoteIdent` of src/lib/sql/quote.ts (backticks, embedded backticks doubled).
import { qualified, quoteIdent } from "../../lib/sql/quote";

export { quoteIdent };

/** `` `schema`.`table` `` — always quoted, so it stays valid for reserved words, dots, spaces and non-ASCII names. */
export function qualifiedName(schema: string, table: string): string {
  return qualified(schema, table);
}

/** Initial statement of a console opened from a table (the console's current schema is the table's schema). */
export function selectAllFrom(table: string): string {
  return `SELECT * FROM ${quoteIdent(table)}`;
}
