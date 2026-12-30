import {
  ApiError,
  api,
  batchUpdateItemsMetadata,
  moveItemsToFolder,
  updateItemMetadata,
  type BatchMetadataPerItemUpdate,
} from "./api";
import { itemDetailsCache } from "./item-details-cache";
import type { BatchMetadataUpdateItem, ItemDetails } from "./types";

export type Decision = "keep" | "reject";
type Change =
  | { kind: "folders"; id: string; added: string[] }
  | { kind: "rating"; id: string; before: number; after: number }
  | { kind: "tags"; id: string; before: string[]; after: string[] }
  | { kind: "decision"; id: string; before?: Decision };
export type RecordChanges = (changes: Change[]) => void;
export type UndoEntry = { changes: Change[]; focus?: string };

const batchPreviousSupport = new Map<string, boolean>();

export function resetOrganizeCapabilityCache(): void {
  batchPreviousSupport.clear();
}

export function setBatchPreviousSupport(profileId: string, supported: boolean): void {
  batchPreviousSupport.set(profileId, supported);
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function normTagKey(tag: string): string {
  return tag.trim().toLowerCase();
}

function applyDeltaPreview(after: readonly string[], toAdd: readonly string[], toRemove: readonly string[]): string[] {
  const removeKeys = new Set(toRemove.map(normTagKey));
  const result = after.filter((tag) => !removeKeys.has(normTagKey(tag)));
  const seen = new Set(result.map(normTagKey));
  for (const tag of toAdd) {
    const key = normTagKey(tag);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(tag);
    }
  }
  return result;
}

function computeTagDelta(before: readonly string[], after: readonly string[]): {
  toAdd: string[];
  toRemove: string[];
  exact: boolean;
} {
  const beforeKeys = new Set(before.map(normTagKey));
  const afterKeys = new Set(after.map(normTagKey));
  const toAdd = before.filter((tag) => !afterKeys.has(normTagKey(tag)));
  const toRemove = after.filter((tag) => !beforeKeys.has(normTagKey(tag)));
  const exact = sameStringArray(applyDeltaPreview(after, toAdd, toRemove), before);
  return { toAdd, toRemove, exact };
}

export function patchItemDetailsCache(items: readonly BatchMetadataUpdateItem[]): void {
  for (const item of items) {
    const cached = itemDetailsCache.get(item.id);
    if (!cached) continue;
    itemDetailsCache.set(item.id, {
      ...cached,
      tags: item.tags,
      annotation: item.annotation,
      sourceUrl: item.sourceUrl,
      provenance: item.provenance,
      rating: item.rating,
      star: item.star,
      modificationTime: item.modificationTime,
      favorite: item.tags.includes("收藏"),
    });
  }
}

export async function snapshots(ids: string[]) {
  const details = new Map<string, ItemDetails>();
  const uniqueIds = [...new Set(ids)];
  // Bound pressure on the library when a large selection is classified.
  for (let i = 0; i < uniqueIds.length; i += 8) {
    await Promise.all(uniqueIds.slice(i, i + 8).map(async (id) => {
      const item = await api<ItemDetails>("/api/items/" + encodeURIComponent(id), { cache: "no-store" });
      if (item.id !== id) throw new Error("素材已变化，请刷新后重试");
      details.set(id, item);
      itemDetailsCache.set(item.id, item);
    }));
  }
  return details;
}

export function metadataChanges(
  before: Pick<ItemDetails, "id" | "rating" | "tags">,
  after: Pick<ItemDetails, "rating" | "tags">,
  patch: { rating?: number; tags?: string[] },
): Change[] {
  const changes: Change[] = [];
  const id = before.id;
  if (patch.rating !== undefined && before.rating !== after.rating) {
    changes.push({ kind: "rating", id, before: before.rating, after: after.rating });
  }
  if (patch.tags && !sameStringArray(before.tags, after.tags)) {
    changes.push({ kind: "tags", id, before: [...before.tags], after: [...after.tags] });
  }
  return changes;
}

export async function editSingle(
  id: string,
  patch: Parameters<typeof updateItemMetadata>[1],
  profileId: string,
  record: RecordChanges,
  shown: ItemDetails | null,
) {
  if (patch.rating === undefined && !patch.tags) {
    const updated = await updateItemMetadata(id, patch, profileId);
    itemDetailsCache.set(updated.id, updated);
    return updated;
  }
  const cached = itemDetailsCache.get(id);
  const effectiveBefore = cached && cached.id === id
    ? { id: cached.id, rating: cached.rating, tags: [...cached.tags] }
    : await snapshots([id]).then((map) => {
        const item = map.get(id)!;
        return { id: item.id, rating: item.rating, tags: [...item.tags] };
      });
  if (patch.tags && (!shown || !sameStringArray(effectiveBefore.tags, shown.tags))) {
    throw new Error("标签已在其他窗口更改，请刷新后重试");
  }
  const updated = await updateItemMetadata(id, patch, profileId);
  itemDetailsCache.set(updated.id, updated);
  record(metadataChanges(effectiveBefore, updated, patch));
  return updated;
}

export async function editBatch(params: Parameters<typeof batchUpdateItemsMetadata>[0], record: RecordChanges) {
  const tags = params.addTags ?? params.removeTags ?? params.setTags;
  if (!tags && params.rating === undefined) {
    const result = await batchUpdateItemsMetadata(params);
    patchItemDetailsCache(result.items);
    return result;
  }

  const support = batchPreviousSupport.get(params.profileId);
  let beforeMap: Map<string, Pick<ItemDetails, "id" | "rating" | "tags">> | undefined;
  if (support === false) {
    beforeMap = await snapshots(params.itemIds);
  } else {
    for (const id of params.itemIds) {
      const cached = itemDetailsCache.get(id);
      if (cached && cached.id === id) {
        if (!beforeMap) beforeMap = new Map();
        beforeMap.set(id, { id: cached.id, rating: cached.rating, tags: [...cached.tags] });
      }
    }
  }

  const result = await batchUpdateItemsMetadata({
    ...params,
    includePrevious: support !== false,
  });

  if (result.items.length > 0) {
    batchPreviousSupport.set(
      params.profileId,
      result.items.every((item) => item.previous !== undefined),
    );
  }

  const changes = result.items.flatMap((item) => {
    const prev = item.previous
      ? { id: item.id, rating: item.previous.rating, tags: item.previous.tags }
      : beforeMap?.get(item.id);
    if (!prev) return [];
    return metadataChanges(prev, item, { rating: params.rating, tags });
  });

  patchItemDetailsCache(result.items);
  record(changes);
  return result;
}

function consumeChanges<T extends Change>(entry: UndoEntry, processed: readonly T[]): void {
  const consumed = new Set<Change>(processed);
  entry.changes = entry.changes.filter((change) => !consumed.has(change));
}

// Consume successful inverses so retrying a partial failure cannot undo the same edit twice.
export async function restoreChanges(
  entry: UndoEntry,
  profile: string,
  active: () => boolean,
  setDecision: (id: string, value?: Decision) => void,
  updated: (item: BatchMetadataUpdateItem) => void,
) {
  let skipped = 0;

  const syncCacheAndEmit = (items: readonly BatchMetadataUpdateItem[]) => {
    patchItemDetailsCache(items);
    if (!active()) return;
    for (const item of items) updated(item);
  };

  // 1. Decisions (in-memory only)
  const decisions = entry.changes.filter((c): c is Extract<Change, { kind: "decision" }> => c.kind === "decision");
  if (decisions.length > 0 && active()) {
    for (const change of decisions) setDecision(change.id, change.before);
    consumeChanges(entry, decisions);
  }

  // 2. Folder additions (batch remove per folderId instead of N serial requests)
  const folderChanges = entry.changes.filter((c): c is Extract<Change, { kind: "folders" }> => c.kind === "folders");
  if (folderChanges.length > 0 && active()) {
    const byFolder = new Map<string, Array<{ change: Extract<Change, { kind: "folders" }>; id: string }>>();
    for (const change of folderChanges) {
      for (const folder of change.added) {
        let bucket = byFolder.get(folder);
        if (!bucket) {
          bucket = [];
          byFolder.set(folder, bucket);
        }
        bucket.push({ change, id: change.id });
      }
    }
    for (const [folder, targets] of byFolder) {
      if (!active()) return skipped;
      const ids = [...new Set(targets.map((t) => t.id))];
      const result = await moveItemsToFolder(ids, folder, null, profile);
      for (const target of targets) {
        target.change.added = target.change.added.filter((f) => f !== folder);
      }
      entry.changes = entry.changes.filter((c) => c.kind !== "folders" || c.added.length > 0);
      if (!result.indexed) throw new Error("已移除分类，索引尚未同步");
    }
  }

  const restoreRatingLegacy = async (changes: Array<Extract<Change, { kind: "rating" }>>) => {
    if (changes.length === 0 || !active()) return;
    const currentMap = await snapshots(changes.map((c) => c.id));
    if (!active()) return;
    const groups = new Map<number, Array<Extract<Change, { kind: "rating" }>>>();
    const stale: Array<Extract<Change, { kind: "rating" }>> = [];
    for (const change of changes) {
      const current = currentMap.get(change.id);
      if (!current || current.rating !== change.after) {
        skipped += 1;
        stale.push(change);
        continue;
      }
      let bucket = groups.get(change.before);
      if (!bucket) {
        bucket = [];
        groups.set(change.before, bucket);
      }
      bucket.push(change);
    }
    if (stale.length > 0) consumeChanges(entry, stale);
    for (const [rating, group] of groups) {
      if (!active()) return;
      if (group.length === 1) {
        const only = group[0]!;
        const item = await updateItemMetadata(only.id, { rating }, profile);
        consumeChanges(entry, group);
        syncCacheAndEmit([item]);
      } else {
        const res = await batchUpdateItemsMetadata({
          itemIds: group.map((c) => c.id),
          profileId: profile,
          rating,
          includePrevious: false,
        });
        consumeChanges(entry, group);
        syncCacheAndEmit(res.items);
      }
    }
  };

  const restoreTagsLegacy = async (changes: Array<Extract<Change, { kind: "tags" }>>) => {
    if (changes.length === 0 || !active()) return;
    const currentMap = await snapshots(changes.map((c) => c.id));
    if (!active()) return;
    const stale: Array<Extract<Change, { kind: "tags" }>> = [];
    const deltaGroups = new Map<string, { toAdd: string[]; toRemove: string[]; items: Array<Extract<Change, { kind: "tags" }>> }>();
    const setGroups = new Map<string, { setTags: string[]; items: Array<Extract<Change, { kind: "tags" }>> }>();

    for (const change of changes) {
      const current = currentMap.get(change.id);
      if (!current || !sameStringArray(current.tags, change.after)) {
        skipped += 1;
        stale.push(change);
        continue;
      }
      const delta = computeTagDelta(change.before, change.after);
      if (delta.exact && (delta.toAdd.length > 0 || delta.toRemove.length > 0)) {
        const key = JSON.stringify({ a: delta.toAdd, r: delta.toRemove });
        let bucket = deltaGroups.get(key);
        if (!bucket) {
          bucket = { toAdd: delta.toAdd, toRemove: delta.toRemove, items: [] };
          deltaGroups.set(key, bucket);
        }
        bucket.items.push(change);
      } else {
        const key = JSON.stringify(change.before);
        let bucket = setGroups.get(key);
        if (!bucket) {
          bucket = { setTags: [...change.before], items: [] };
          setGroups.set(key, bucket);
        }
        bucket.items.push(change);
      }
    }

    if (stale.length > 0) consumeChanges(entry, stale);

    for (const group of deltaGroups.values()) {
      if (!active()) return;
      if (group.items.length === 1) {
        const only = group.items[0]!;
        const item = await updateItemMetadata(only.id, { tags: only.before }, profile);
        consumeChanges(entry, group.items);
        syncCacheAndEmit([item]);
      } else {
        const res = await batchUpdateItemsMetadata({
          itemIds: group.items.map((c) => c.id),
          profileId: profile,
          ...(group.toAdd.length > 0 ? { addTags: group.toAdd } : {}),
          ...(group.toRemove.length > 0 ? { removeTags: group.toRemove } : {}),
          includePrevious: false,
        });
        consumeChanges(entry, group.items);
        syncCacheAndEmit(res.items);
      }
    }

    for (const group of setGroups.values()) {
      if (!active()) return;
      if (group.items.length === 1) {
        const only = group.items[0]!;
        const item = await updateItemMetadata(only.id, { tags: group.setTags }, profile);
        consumeChanges(entry, group.items);
        syncCacheAndEmit([item]);
      } else {
        const res = await batchUpdateItemsMetadata({
          itemIds: group.items.map((c) => c.id),
          profileId: profile,
          setTags: group.setTags,
          includePrevious: false,
        });
        consumeChanges(entry, group.items);
        syncCacheAndEmit(res.items);
      }
    }
  };

  // 3. Rating changes (1 batch request with server-side stale check on modern backends)
  const ratingChanges = entry.changes.filter((c): c is Extract<Change, { kind: "rating" }> => c.kind === "rating");
  if (ratingChanges.length > 0 && active()) {
    if (batchPreviousSupport.get(profile) === false) {
      await restoreRatingLegacy(ratingChanges);
    } else {
      const first = ratingChanges[0]!;
      const homogeneous = ratingChanges.every((c) => c.before === first.before && c.after === first.after);
      try {
        const res = homogeneous
          ? await batchUpdateItemsMetadata({
              itemIds: ratingChanges.map((c) => c.id),
              profileId: profile,
              rating: first.before,
              expectedRating: first.after,
              includePrevious: false,
            })
          : await batchUpdateItemsMetadata({
              itemIds: ratingChanges.map((c) => c.id),
              profileId: profile,
              updates: ratingChanges.map((c): BatchMetadataPerItemUpdate => ({
                id: c.id,
                rating: c.before,
                expectedRating: c.after,
              })),
              includePrevious: false,
            });
        if (
          batchPreviousSupport.get(profile) === undefined &&
          res.updated === 0 &&
          (res.skipped ?? 0) === 0
        ) {
          batchPreviousSupport.set(profile, false);
          await restoreRatingLegacy(ratingChanges);
        } else {
          skipped += res.skipped ?? 0;
          consumeChanges(entry, ratingChanges);
          syncCacheAndEmit(res.items);
        }
      } catch (error) {
        if (
          batchPreviousSupport.get(profile) === undefined &&
          error instanceof ApiError &&
          (error.status === 400 || error.status === 422)
        ) {
          batchPreviousSupport.set(profile, false);
          await restoreRatingLegacy(ratingChanges);
        } else {
          throw error;
        }
      }
    }
  }

  // 4. Tag changes (1 batch request with server-side stale check on modern backends)
  const tagChanges = entry.changes.filter((c): c is Extract<Change, { kind: "tags" }> => c.kind === "tags");
  if (tagChanges.length > 0 && active()) {
    if (batchPreviousSupport.get(profile) === false) {
      await restoreTagsLegacy(tagChanges);
    } else {
      const first = tagChanges[0]!;
      const homogeneous = tagChanges.every(
        (c) => sameStringArray(c.before, first.before) && sameStringArray(c.after, first.after),
      );
      try {
        const res = homogeneous
          ? await batchUpdateItemsMetadata({
              itemIds: tagChanges.map((c) => c.id),
              profileId: profile,
              setTags: first.before,
              expectedTags: first.after,
              includePrevious: false,
            })
          : await batchUpdateItemsMetadata({
              itemIds: tagChanges.map((c) => c.id),
              profileId: profile,
              updates: tagChanges.map((c): BatchMetadataPerItemUpdate => ({
                id: c.id,
                setTags: c.before,
                expectedTags: c.after,
              })),
              includePrevious: false,
            });
        if (
          batchPreviousSupport.get(profile) === undefined &&
          res.updated === 0 &&
          (res.skipped ?? 0) === 0
        ) {
          batchPreviousSupport.set(profile, false);
          await restoreTagsLegacy(tagChanges);
        } else {
          skipped += res.skipped ?? 0;
          consumeChanges(entry, tagChanges);
          syncCacheAndEmit(res.items);
        }
      } catch (error) {
        if (
          batchPreviousSupport.get(profile) === undefined &&
          error instanceof ApiError &&
          (error.status === 400 || error.status === 422)
        ) {
          batchPreviousSupport.set(profile, false);
          await restoreTagsLegacy(tagChanges);
        } else {
          throw error;
        }
      }
    }
  }

  return skipped;
}
