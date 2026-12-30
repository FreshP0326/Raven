import { buffer } from "node:stream/consumers";
import { classifyMediaType } from "./media-types.js";
import type { SimilarityScanSource } from "./similarity-cleanup.js";
import type { PhashPrecomputeSource } from "./phash-precompute.js";
import type { SimilaritySourceItem } from "./types.js";
import type { VaultApplicationService } from "./vault/index.js";

export function vaultSimilarityKey(vault: VaultApplicationService): string | null {
  const { lifecycleState, vaultId, incarnationId } = vault.getHealth();
  return lifecycleState === "RUNNING" ? `${vaultId}:${incarnationId}` : null;
}

async function readVaultImage(vault: VaultApplicationService, item: SimilaritySourceItem): Promise<Buffer | null> {
  try {
    const hint = item.contentHash ? { contentHash: item.contentHash, ext: item.ext, name: item.name } : undefined;
    const media = await vault.openImageForHash(item.id, hint);
    try {
      return await buffer(media.stream);
    } finally {
      media.stream.destroy();
      media.release();
    }
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 404 || status === 422 || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function vaultSimilaritySource(vault: VaultApplicationService): SimilarityScanSource | null {
  const release = vault.acquireSimilarityScan();
  if (!release) return null;
  const key = vaultSimilarityKey(vault) ?? undefined;

  return {
    key,
    release,
    scanAnchor: (id, threshold) => vault.scanAnchor(id, threshold),
    async getArtistFolders(folderId) {
      if(folderId?.startsWith("creator:")||folderId?.startsWith("item:")){
        const name=folderId.startsWith("creator:")?"创作者作品":"当前图片";
        return [{id:folderId,name,path:name}];
      }
      const rows = await vault.getFolderTree("structure");
      const parents = new Set(rows.filter((row) => row.name === "0X_画师分类").map((row) => row.id));
      return rows
        .filter((row) => folderId ? row.uid === folderId : parents.has(row.parent_id))
        .map((row) => ({ id: String(row.uid), name: String(row.name), path: String(row.full_path) }))
        .sort((a, b) => a.path.localeCompare(b.path));
    },
    async getSimilarityItems(folderId) {
      const items: SimilaritySourceItem[] = [];
      let cursor: string | null = null;
      if (folderId.startsWith("item:")) {
        do {
          const page = await vault.listCatalogPage({ scope: "live", similarityImages: true, limit: 5000, cursor });
          for (const row of page.items) {
            if (classifyMediaType(row.ext) === "image") items.push({ ...row, rating: row.rating ?? 0, thumbnailPath: null });
          }
          cursor = page.nextCursor;
        } while (cursor);
        return items;
      }
      do {
        const page = await vault.searchAssets({
          ...(folderId.startsWith("creator:")?{creatorIds:[folderId.slice(8)]}:{folderUid:folderId}),
          includeSubfolders: true,
          mediaType: "image",
          isDeleted: false,
          limit: 200,
          sort: "name",
          cursor,
        });
        for (const asset of page.items) {
          // Existing imports may have defaulted media_type to image.
          if (classifyMediaType(asset.ext) !== "image") continue;
          items.push({
            id: asset.uid,
            name: asset.name,
            ext: asset.ext,
            size: asset.size,
            width: asset.width,
            height: asset.height,
            modificationTime: asset.modification_time,
            rating: asset.star,
            isDeleted: Boolean(asset.is_deleted),
            thumbnailPath: null,
            contentHash: asset.content_hash,
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return items;
    },
    async readThumbnail(item) {
      return readVaultImage(vault, item);
    },
    getCachedPhashes(itemIds) {
      return vault.getCachedPhashes(itemIds);
    },
    saveCachedPhashes(entries) {
      return vault.saveCachedPhashes(entries);
    },
    async moveToTrash(itemIds) {
      await vault.mutateAssets({ op: "softDelete", assetUids: itemIds, onlyUnrated: true });
    },
  };
}

export function vaultPhashPrecomputeSource(vault: VaultApplicationService): PhashPrecomputeSource {
  return {
    getPendingPhashItems: (afterId, limit) => vault.getPendingPhashItems(afterId, limit),
    readThumbnail: (item) => readVaultImage(vault, item),
    saveCachedPhashes: (entries) => vault.saveCachedPhashes(entries),
  };
}
