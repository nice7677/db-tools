import { api } from "../../api/db";
import type { DataSource } from "../../api/types";
import { invalidateMeta } from "../../meta";
import { attempt, confirmDialog, useStore } from "../../store";

/**
 * Removes a data source after confirmation (its connection is closed and the stored password deleted).
 * Open tabs are left alone. Resolves true when it was removed.
 */
export async function removeDataSource(ds: Pick<DataSource, "id" | "name">): Promise<boolean> {
  const tabs = useStore.getState().tabs.filter((t) => t.spec.dsId === ds.id).length;
  const ok = await confirmDialog(
    "Remove Data Source",
    `Remove data source '${ds.name}'?\n\nIts saved password is deleted as well.` +
      (tabs > 0 ? `\n${tabs} open tab${tabs === 1 ? "" : "s"} of this data source will stay open but can no longer run queries.` : ""),
    { okLabel: "Remove", danger: true },
  );
  if (!ok) return false;
  const s = useStore.getState();
  if (s.connections[ds.id]) await s.disconnect(ds.id);
  const removed = await attempt(`Cannot remove '${ds.name}'`, () => api.dsDelete(ds.id));
  await useStore.getState().loadDataSources();
  if (removed) invalidateMeta(ds.id);
  return removed;
}
