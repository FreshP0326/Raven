import { api, batchUpdateItemsMetadata, moveItemsToFolder, updateItemMetadata } from "./api";
import type { ItemDetails } from "./types";

export type Decision = "keep" | "reject";
type Change =
  | { kind: "folders"; id: string; added: string[] }
  | { kind: "rating"; id: string; before: number; after: number }
  | { kind: "tags"; id: string; before: string[]; after: string[] }
  | { kind: "decision"; id: string; before?: Decision };
export type RecordChanges = (changes: Change[]) => void;
export type UndoEntry = { changes: Change[]; focus?: string };

export async function snapshots(ids: string[]) {
  const details = new Map<string, ItemDetails>();
  // Bound pressure on the library when a large selection is classified.
  for (let i = 0; i < ids.length; i += 8) {
    await Promise.all(ids.slice(i, i + 8).map(async id => {
      const item = await api<ItemDetails>("/api/items/" + encodeURIComponent(id), { cache: "no-store" });
      if (item.id !== id) throw new Error("素材已变化，请刷新后重试");
      details.set(id, item);
    }));
  }
  return details;
}

export function metadataChanges(before: Pick<ItemDetails, "id" | "rating" | "tags">, after: Pick<ItemDetails, "rating" | "tags">, patch: { rating?: number; tags?: string[] }): Change[] {
  const id = before.id;
  if (patch.rating !== undefined && before.rating !== after.rating)
    return [{ kind: "rating", id, before: before.rating, after: after.rating }];
  if (patch.tags && JSON.stringify(before.tags) !== JSON.stringify(after.tags))
    return [{ kind: "tags", id, before: before.tags, after: after.tags }];
  return [];
}

export async function editSingle(id: string, patch: Parameters<typeof updateItemMetadata>[1], profileId: string,
  record: RecordChanges, shown: ItemDetails | null) {
  if (patch.rating === undefined && !patch.tags) return updateItemMetadata(id, patch, profileId);
  const before = (await snapshots([id])).get(id)!;
  if (patch.tags && JSON.stringify(before.tags) !== JSON.stringify(shown?.tags))
    throw new Error("标签已在其他窗口更改，请刷新后重试");
  const updated = await updateItemMetadata(id, patch, profileId);
  record(metadataChanges(before, updated, patch));
  return updated;
}

export async function editBatch(params: Parameters<typeof batchUpdateItemsMetadata>[0], record: RecordChanges) {
  const tags = params.addTags ?? params.removeTags ?? params.setTags;
  if (!tags && params.rating === undefined) return batchUpdateItemsMetadata(params);
  const before = await snapshots(params.itemIds);
  const result = await batchUpdateItemsMetadata(params);
  record(result.items.flatMap(item => metadataChanges(before.get(item.id)!, item, { rating: params.rating, tags })));
  return result;
}

// Consume successful inverses so retrying a partial failure cannot undo the same edit twice.
export async function restoreChanges(entry: UndoEntry, profile: string, active: () => boolean,
  setDecision: (id: string, value?: Decision) => void, updated: (item: ItemDetails) => void) {
  let skipped = 0;
  while (entry.changes.length && active()) {
    const change = entry.changes[0];
    const { id } = change;
    if (change.kind === "decision") {
      setDecision(id, change.before);
    } else {
      const current = (await snapshots([id])).get(id)!;
      if (!active()) return skipped;
      if (change.kind === "folders") {
        while (change.added.length && active()) {
          const folder = change.added[0];
          if (current.folderIds.includes(folder)) {
            const result = await moveItemsToFolder([id], folder, null, profile);
            change.added.shift();
            if (!result.indexed) throw new Error("已移除分类，索引尚未同步");
          } else change.added.shift();
        }
      } else {
        if (JSON.stringify(current[change.kind]) !== JSON.stringify(change.after)) {
          skipped++;
          entry.changes.shift();
          continue;
        }
        const patch = change.kind === "rating" ? { rating: change.before } : { tags: change.before };
        const item = await updateItemMetadata(id, patch, profile);
        if (active()) updated(item);
      }
    }
    entry.changes.shift();
  }
  return skipped;
}
