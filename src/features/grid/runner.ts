import { api, newId } from "../../api/db";
import type { ExecRequest, QueryResult } from "../../api/types";

/**
 * One "latest wins" query channel: starting a statement cancels the one still running on this slot, and a
 * superseded or cancelled statement resolves to `null` — its late result or error can never overwrite newer state.
 */
export class QuerySlot {
  private current: string | null = null;

  get busy(): boolean { return this.current !== null; }

  /** Resolves with the result, or `null` when a newer `run` / `cancel` took over. Rejects with the `DbError` otherwise. */
  async run(req: Omit<ExecRequest, "queryId">): Promise<QueryResult | null> {
    this.cancel();
    const queryId = newId();
    this.current = queryId;
    try {
      const res = await api.execute({ ...req, queryId });
      if (this.current !== queryId) return null;
      this.current = null;
      return res;
    } catch (e) {
      if (this.current !== queryId) return null;
      this.current = null;
      throw e;
    }
  }

  /** Stops the running statement on the server (KILL QUERY); whoever awaits it gets `null`. */
  cancel(): void {
    const id = this.current;
    this.current = null;
    if (id) api.cancel(id).catch(() => { /* already finished */ });
  }
}
