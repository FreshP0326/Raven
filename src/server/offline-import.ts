import { readNote } from "./notes.js";
import { copyFile, mkdir, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { readStableJson } from "./stable-json.js";
import { readFormatMetadata } from "./format-metadata.js";
import { normalizeTag } from "./media-types.js";
import type { EagleFolder, EagleItem, EagleTagGroup, LibraryMetadata } from "./types.js";

const libraryWrites = new Map<string, Promise<void>>();
type MtimeCache = { signature: string; value: Record<string, number> };
const mtimeCaches = new Map<string, MtimeCache>();

export class OfflineImportUncertainError extends Error {}

function eagleId(): string {
  return randomUUID().replaceAll("-", "").slice(0, 13).toUpperCase();
}

async function withLibraryLock<T>(libraryRoot: string, action: () => Promise<T>): Promise<T> {
  const previous = libraryWrites.get(libraryRoot) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  libraryWrites.set(libraryRoot, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (libraryWrites.get(libraryRoot) === tail) libraryWrites.delete(libraryRoot);
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value));
    await rename(temp, path);
  } catch (error) {
    try { await rm(temp, { force: true }); } catch { /* Preserve the write error. */ }
    throw error;
  }
  try {
    await rm(temp, { force: true });
  } catch {
    // The rename committed the file; a leftover temp file is safe to clean up later.
  }
}

async function readMtimeCached(path: string, libraryRoot: string): Promise<Record<string, number>> {
  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(path);
  } catch {
    throw new Error("素材库元数据无法读取");
  }
  const signature = `${fileStat.size}:${fileStat.mtimeMs}`;
  const cached = mtimeCaches.get(libraryRoot);
  if (cached?.signature === signature) return { ...cached.value };
  const result = await readStableJson<Record<string, number>>(path);
  if (result.state !== "ok" || !result.value || typeof result.value !== "object" || Array.isArray(result.value)) {
    throw new Error("素材库元数据无法读取");
  }
  const value = result.value;
  mtimeCaches.set(libraryRoot, { signature, value });
  return { ...value };
}

function findFolder(folders: EagleFolder[], id: string | null): EagleFolder | null {
  if (!id) return null;
  for (const folder of folders) {
    if (folder.id === id) return folder;
    const child = findFolder(folder.children ?? [], id);
    if (child) return child;
  }
  return null;
}

function findParentId(folders: EagleFolder[], id: string, parentId: string | null = null): string | null | undefined {
  for (const folder of folders) {
    if (folder.id === id) return parentId;
    const found = findParentId(folder.children ?? [], id, folder.id);
    if (found !== undefined) return found;
  }
  return undefined;
}

export async function validateLibraryRoot(libraryRoot: string): Promise<string> {
  const canonical = await realpath(libraryRoot);
  const images = await stat(join(canonical, "images"));
  if (!images.isDirectory()) throw new Error("目录缺少有效的 Eagle 素材库文件");
  return canonical;
}

export async function eagleNotePath(root: string, id: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error("无效的笔记 ID");
  const folder = join(await realpath(root), "images", id + ".info");
  if (await realpath(folder) !== folder) throw new Error("笔记路径无效");
  const files = (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isFile() && /\.txt$/i.test(entry.name));
  if (files.length !== 1) throw new Error("无法确认笔记原件");
  return join(folder, files[0]!.name);
}

export async function saveEagleNote(root: string, id: string, version: string, data: Buffer, check: () => Promise<boolean>) {
  const canonical = await validateLibraryRoot(root);
  return withLibraryLock(canonical, async () => {
    const path = await eagleNotePath(canonical, id);
    const metadataPath = join(canonical, "images", id + ".info", "metadata.json");
    const result = await readStableJson<EagleItem>(metadataPath);
    if (result.state !== "ok" || result.value.id !== id || result.value.isDeleted || result.value.ext.toLowerCase() !== "txt") throw new Error("笔记已移除");
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, data, { flag: "wx" });
      const online = await check();
      if ((await readNote(path)).version !== version) throw new Error("笔记已被修改，请保留草稿并重新打开");
      const stamp = Math.max(Date.now(), (result.value.modificationTime ?? 0) + 1);
      const mtimePath = join(canonical, "mtime.json");
      const mtime = online ? null : await readMtimeCached(mtimePath, canonical);
      if (!mtime) {
        await rename(temp, path);
        return stamp;
      }
      // Reserve rollback copies before replacing anything, even on a nearly full disk.
      const originals = [path, metadataPath];
      const backups = originals.map(file => file + "." + randomUUID() + ".bak");
      let committed = 0;
      const retained = new Set<string>();
      try {
        for (const [i, file] of originals.entries()) await copyFile(file, backups[i]!);
        if ((await readNote(path)).version !== version) throw new Error("笔记已被修改，请保留草稿并重新打开");
        await rename(temp, path);
        committed++;
        await writeJsonAtomic(metadataPath, { ...result.value, size: data.length, modificationTime: stamp, mtime: stamp, lastModified: stamp });
        committed++;
        mtime[id] = stamp;
        await writeJsonAtomic(mtimePath, mtime);
        return stamp;
      } catch (error) {
        while (committed > 0) {
          const i = --committed;
          try { await rename(backups[i]!, originals[i]!); }
          catch { retained.add(backups[i]!); }
        }
        if (retained.size) throw new OfflineImportUncertainError("笔记回滚未完成，请保留草稿并检查素材目录中的备份：" + [...retained].map(file => basename(file)).join("、"));
        throw error;
      } finally {
        for (const file of backups) if (!retained.has(file)) await rm(file, { force: true }).catch(() => undefined);
      }
    } finally { await rm(temp, { force: true }).catch(() => undefined); }
  });
}

export interface OfflineImportParams {
  sourceUrl?: string;
  libraryRoot: string;
  stagingPath: string;
  relativePath: string;
  targetFolderId: string | null;
}

function validateOfflineRelativePath(relativePath: string): void {
  const segments = relativePath.split("/");
  const fileName = segments.at(-1) ?? "";
  if (!relativePath || segments.some((segment) => !segment || segment === "." || segment === "..")
    || relativePath.includes("\\") || !extname(fileName)
    || [...relativePath].some((char) => char.charCodeAt(0) < 32)) {
    throw new Error("文件相对路径不合法");
  }
}

/** Commit one offline import batch with one metadata read and one mtime rewrite. */
export async function writeItemsOffline(paramsList: OfflineImportParams[]): Promise<string[]> {
  if (paramsList.length === 0) return [];
  for (const params of paramsList) validateOfflineRelativePath(params.relativePath);
  const canonical = await validateLibraryRoot(paramsList[0]!.libraryRoot);
  if (paramsList.some((params) => params.libraryRoot !== paramsList[0]!.libraryRoot)) throw new Error("批次不能跨素材库导入");
  return withLibraryLock(canonical, async () => {
    const metadataPath = join(canonical, "metadata.json");
    const mtimePath = join(canonical, "mtime.json");
    const [metadataResult, mtime] = await Promise.all([
      readStableJson<LibraryMetadata>(metadataPath),
      readMtimeCached(mtimePath, canonical),
    ]);
    if (metadataResult.state !== "ok" || !Array.isArray(metadataResult.value.folders)) throw new Error("素材库元数据无法读取");

    const metadata = metadataResult.value;
    const originalMetadata = structuredClone(metadata);
    const createdFolderIds: string[] = [];

    const prepared: Array<{ itemId: string; itemDir: string; stagingItemDir: string }> = [];
    let publishedCount = 0;
    let foldersPublished = false;
    try {
      let latestMtime = Date.now();
      for (const [key, value] of Object.entries(mtime)) {
        if (key !== "all" && Number.isFinite(value) && value > latestMtime) latestMtime = value;
      }

      for (const params of paramsList) {
        let parentId = params.targetFolderId;
        if (parentId && !findFolder(metadata.folders, parentId)) throw new Error("目标文件夹已不存在，请刷新后重试");
        for (const segment of params.relativePath.split("/").slice(0, -1)) {
          const parent = findFolder(metadata.folders, parentId);
          const siblings = parent ? (parent.children ??= []) : metadata.folders;
          let folder = siblings.find((entry) => entry.name === segment);
          if (!folder) {
            folder = { id: eagleId(), name: segment, children: [], modificationTime: Date.now() };
            siblings.push(folder);
            createdFolderIds.push(folder.id);
          }
          parentId = folder.id;
        }

        const name = basename(params.relativePath);
        const extension = extname(name);
        const itemName = basename(name, extension);
        const ext = extension.slice(1).toLowerCase();
        const itemId = eagleId();
        const itemDir = join(canonical, "images", `${itemId}.info`);
        const stagingItemDir = join(canonical, "images", `.${itemId}.tmp`);
        await mkdir(stagingItemDir);
        prepared.push({ itemId, itemDir, stagingItemDir });
        const originalPath = join(stagingItemDir, `${itemName}.${ext}`);
        try {
          await rename(params.stagingPath, originalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
          await copyFile(params.stagingPath, originalPath);
        }
        const fileStat = await stat(originalPath);
        const now = Date.now();
        const item: EagleItem = {
          id: itemId, name: itemName, ext, size: fileStat.size,
          ...await readFormatMetadata(originalPath, ext),
          btime: now, mtime: Math.floor(fileStat.mtimeMs), modificationTime: now,
          lastModified: now, url: params.sourceUrl ?? "", annotation: "", folders: parentId ? [parentId] : [], tags: [], isDeleted: false,
        };
        mtime[itemId] = ++latestMtime;
        await writeJsonAtomic(join(stagingItemDir, "metadata.json"), item);
      }

      if (createdFolderIds.length > 0) {
        metadata.modificationTime = Date.now();
        await writeJsonAtomic(metadataPath, metadata);
        foldersPublished = true;
      }
      for (const entry of prepared) {
        await rename(entry.stagingItemDir, entry.itemDir);
        publishedCount++;
      }
      mtime.all = (Number(mtime.all) || 0) + prepared.length;
      await writeJsonAtomic(mtimePath, mtime);
      const updated = await stat(mtimePath);
      mtimeCaches.set(canonical, { signature: `${updated.size}:${updated.mtimeMs}`, value: mtime });
      return prepared.map((item) => item.itemId);
    } catch (error) {
      for (const entry of prepared.slice(publishedCount)) await rm(entry.stagingItemDir, { recursive: true, force: true });
      if (publishedCount > 0) throw new OfflineImportUncertainError("部分素材已写入库目录，但索引标记未确认。请刷新画廊检查，避免重复导入");
      if (foldersPublished) await writeJsonAtomic(metadataPath, originalMetadata);
      throw error;
    }
  });
}

export async function writeItemOffline(params: OfflineImportParams): Promise<void> {
  await writeItemsOffline([params]);
}

/** Remove a folder subtree and its memberships, preserving every original and other memberships. */
export async function deleteFolderOffline(libraryRoot: string, folderId: string, assertWritable: () => Promise<void>): Promise<void> {
  const canonical = await validateLibraryRoot(libraryRoot);
  await withLibraryLock(canonical, async () => {
    await assertWritable();
    const metadataPath = join(canonical, "metadata.json");
    const mtimePath = join(canonical, "mtime.json");
    const metadata = await readStableJson<LibraryMetadata>(metadataPath);
    if (metadata.state !== "ok" || !metadata.value || typeof metadata.value !== "object" || !Array.isArray(metadata.value.folders)) {
      throw new Error("素材库元数据无法读取");
    }
    const target = findFolder(metadata.value.folders, folderId);
    if (!target) throw new Error("文件夹已不存在，请刷新后重试");
    const removed = new Set<string>();
    const collect = (folder: EagleFolder): void => {
      removed.add(folder.id);
      for (const child of folder.children ?? []) collect(child);
    };
    collect(target);
    const prune = (folders: EagleFolder[]): EagleFolder[] => folders.filter((folder) => !removed.has(folder.id))
      .map((folder) => ({ ...folder, children: prune(folder.children ?? []) }));
    const mtime = await readMtimeCached(mtimePath, canonical);
    const originalMtime = { ...mtime };
    let marker = Date.now();
    for (const [key, value] of Object.entries(mtime)) if (key !== "all" && Number.isFinite(value)) marker = Math.max(marker, value);
    const changes: Array<{ path: string; before: EagleItem; after: EagleItem }> = [];
    const entries = (await readdir(join(canonical, "images"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.endsWith(".info"));
    for (let offset = 0; offset < entries.length; offset += 32) {
      const batch = await Promise.all(entries.slice(offset, offset + 32).map(async (entry) => {
        const path = join(canonical, "images", entry.name, "metadata.json");
        const result = await readStableJson<EagleItem>(path);
        if (result.state !== "ok" || !result.value || typeof result.value !== "object" || Array.isArray(result.value)
          || result.value.id !== entry.name.slice(0, -5)
          || (result.value.folders !== undefined && (!Array.isArray(result.value.folders) || result.value.folders.some((id) => typeof id !== "string")))) return null;
        const before = result.value;
        const folders = (before.folders ?? []).filter((id) => !removed.has(id));
        if (folders.length === (before.folders ?? []).length) return null;
        return { path, before, after: { ...before, folders } };
      }));
      changes.push(...batch.filter((change): change is NonNullable<typeof change> => change !== null));
    }
    const written: typeof changes = [];
    let metadataWriteAttempted = false;
    let mtimeWriteAttempted = false;
    try {
      await assertWritable();
      for (const change of changes) {
        await writeJsonAtomic(change.path, change.after);
        written.push(change);
        mtime[change.before.id] = ++marker;
      }
      await assertWritable();
      await writeJsonAtomic(metadataPath, { ...metadata.value, folders: prune(metadata.value.folders), modificationTime: ++marker });
      metadataWriteAttempted = true;
      if (changes.length > 0) await writeJsonAtomic(mtimePath, mtime);
      if (changes.length > 0) mtimeWriteAttempted = true;
      mtimeCaches.delete(canonical);
    } catch (error) {
      mtimeCaches.delete(canonical);
      let rollbackFailed = false;
      for (const change of written) {
        try { await writeJsonAtomic(change.path, change.before); }
        catch { rollbackFailed = true; }
      }
      if (metadataWriteAttempted) {
        try { await writeJsonAtomic(metadataPath, metadata.value); }
        catch { rollbackFailed = true; }
      }
      if (mtimeWriteAttempted) {
        try { await writeJsonAtomic(mtimePath, originalMtime); }
        catch { rollbackFailed = true; }
      }
      if (rollbackFailed) {
        throw new Error("文件夹删除未完成且回滚失败，请刷新素材库检查；素材原文件保留");
      }
      throw error;
    }
  });
}

/** Soft-delete originals in place so Eagle can restore them from its recycle bin. */
export async function trashItemsOffline(libraryRoot: string, itemIds: string[], assertActive: () => void): Promise<void> {
  const unique = [...new Set(itemIds)];
  if (unique.some((id) => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) throw new Error("素材选择无效");
  const canonical = await validateLibraryRoot(libraryRoot);
  await withLibraryLock(canonical, async () => {
    const mtimePath = join(canonical, "mtime.json");
    const originalMtime = await readMtimeCached(mtimePath, canonical);
    const nextMtime = { ...originalMtime };
    const items = await Promise.all(unique.map(async (id) => {
      const path = join(canonical, "images", `${id}.info`, "metadata.json");
      const result = await readStableJson<EagleItem>(path);
      if (result.state !== "ok" || result.value.id !== id) throw new Error("素材已不存在，请刷新后重试");
      return { path, item: result.value };
    }));
    let latestMtime = Date.now();
    for (const [key, value] of Object.entries(nextMtime)) {
      if (key !== "all" && Number.isFinite(value)) latestMtime = Math.max(latestMtime, value);
    }
    const written: Array<{ path: string; before: EagleItem }> = [];
    let mtimeWriteAttempted = false;
    try {
      assertActive();
      for (const { path, item } of items) {
        assertActive();
        const modificationTime = ++latestMtime;
        await writeJsonAtomic(path, { ...item, isDeleted: true, modificationTime });
        written.push({ path, before: item });
        nextMtime[item.id] = modificationTime;
      }
      mtimeWriteAttempted = true;
      await writeJsonAtomic(mtimePath, nextMtime);
      const updated = await stat(mtimePath);
      mtimeCaches.set(canonical, { signature: `${updated.size}:${updated.mtimeMs}`, value: nextMtime });
    } catch (error) {
      mtimeCaches.delete(canonical);
      let rollbackFailed = false;
      for (const entry of written) {
        try { await writeJsonAtomic(entry.path, entry.before); }
        catch { rollbackFailed = true; }
      }
      if (mtimeWriteAttempted) {
        try { await writeJsonAtomic(mtimePath, originalMtime); }
        catch { rollbackFailed = true; }
      }
      if (rollbackFailed) throw new Error("部分素材可能已移入回收站，请刷新素材库检查");
      throw error;
    }
  });
}

export class EmptyTrashPartialError extends Error {
  constructor(message: string, readonly deletedIds: string[]) {
    super(message);
  }
}

export interface RestoredOfflineItem {
  id: string;
  modificationTime: number;
}

/** Restore soft-deleted items in place by clearing isDeleted in metadata.json while Eagle is closed. */
export async function restoreItemsOffline(
  libraryRoot: string,
  itemIds: string[],
  assertWritable: () => Promise<void>,
): Promise<{ restored: number; restoredItems: RestoredOfflineItem[] }> {
  const unique = [...new Set(itemIds)];
  if (unique.some((id) => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) throw new Error("素材选择无效");
  if (unique.length === 0) return { restored: 0, restoredItems: [] };
  const canonical = await validateLibraryRoot(libraryRoot);
  return withLibraryLock(canonical, async () => {
    await assertWritable();
    const mtimePath = join(canonical, "mtime.json");
    const originalMtime = await readMtimeCached(mtimePath, canonical);
    const nextMtime = { ...originalMtime };
    const items = await Promise.all(unique.map(async (id) => {
      const path = join(canonical, "images", `${id}.info`, "metadata.json");
      const result = await readStableJson<EagleItem>(path);
      if (result.state !== "ok" || !result.value || typeof result.value !== "object" || result.value.id !== id) {
        throw new Error("素材已不存在，请刷新后重试");
      }
      return { path, item: result.value };
    }));
    let latestMtime = Date.now();
    for (const [key, value] of Object.entries(nextMtime)) {
      if (key !== "all" && Number.isFinite(value)) latestMtime = Math.max(latestMtime, value);
    }
    const changes: Array<{ path: string; before: EagleItem; after: EagleItem; modificationTime: number }> = [];
    for (const { path, item } of items) {
      if (!item.isDeleted) continue;
      const modificationTime = ++latestMtime;
      changes.push({ path, before: item, after: { ...item, isDeleted: false, modificationTime }, modificationTime });
    }
    if (changes.length === 0) return { restored: 0, restoredItems: [] };

    const written: typeof changes = [];
    let mtimeWriteAttempted = false;
    try {
      await assertWritable();
      for (const change of changes) {
        await writeJsonAtomic(change.path, change.after);
        written.push(change);
        nextMtime[change.before.id] = change.modificationTime;
      }
      mtimeWriteAttempted = true;
      await writeJsonAtomic(mtimePath, nextMtime);
      const updated = await stat(mtimePath);
      mtimeCaches.set(canonical, { signature: `${updated.size}:${updated.mtimeMs}`, value: nextMtime });
      return {
        restored: written.length,
        restoredItems: written.map((entry) => ({ id: entry.before.id, modificationTime: entry.modificationTime })),
      };
    } catch (error) {
      mtimeCaches.delete(canonical);
      let rollbackFailed = false;
      for (const change of written) {
        try { await writeJsonAtomic(change.path, change.before); }
        catch { rollbackFailed = true; }
      }
      if (mtimeWriteAttempted) {
        try { await writeJsonAtomic(mtimePath, originalMtime); }
        catch { rollbackFailed = true; }
      }
      if (rollbackFailed) throw new Error("素材还原未完成且回滚失败，请刷新素材库检查");
      throw error;
    }
  });
}

export interface EmptyTrashOfflineProgress {
  phase: "scanning" | "deleting-records" | "reclaiming-disk";
  processed: number;
  total: number;
  deletedIds: string[];
  reclaimedBytes?: number;
}

export interface EmptyTrashOfflineOptions {
  candidateIds?: string[];
  sliceSize?: number;
  yieldMs?: number;
  onProgress?: (progress: EmptyTrashOfflineProgress) => void;
  onSliceCommitted?: (deletedIds: string[]) => void;
  waitIfPaused?: () => Promise<boolean>;
  isStopped?: () => boolean;
}

async function inspectTrashedCandidate(
  imagesDir: string,
  id: string,
): Promise<{ id: string; dir: string; size: number } | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const dir = join(imagesDir, `${id}.info`);
  const result = await readStableJson<EagleItem>(join(dir, "metadata.json"));
  if (result.state !== "ok" || !result.value || typeof result.value !== "object" || Array.isArray(result.value)) {
    return null;
  }
  if (result.value.id !== id || result.value.isDeleted !== true) return null;
  const size = typeof result.value.size === "number" && Number.isFinite(result.value.size) && result.value.size > 0
    ? result.value.size
    : 0;
  return { id, dir, size };
}

async function collectTrashedItemsOnDisk(
  imagesDir: string,
  opts?: Pick<EmptyTrashOfflineOptions, "candidateIds" | "waitIfPaused" | "isStopped">,
): Promise<{ items: Array<{ id: string; dir: string; size: number }>; stopped: boolean }> {
  const trashed: Array<{ id: string; dir: string; size: number }> = [];
  const ids: string[] = opts?.candidateIds !== undefined
    ? [...new Set(opts.candidateIds)]
    : (await readdir(imagesDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && entry.name.endsWith(".info"))
        .map((entry) => entry.name.slice(0, -5));

  for (let offset = 0; offset < ids.length; offset += 32) {
    if (opts?.isStopped?.()) return { items: trashed, stopped: true };
    if (opts?.waitIfPaused) {
      const keepGoing = await opts.waitIfPaused();
      if (!keepGoing) return { items: trashed, stopped: true };
    }
    const batch = await Promise.all(ids.slice(offset, offset + 32).map((id) => inspectTrashedCandidate(imagesDir, id)));
    trashed.push(...batch.filter((item): item is NonNullable<typeof item> => item !== null));
  }
  return { items: trashed, stopped: false };
}

async function commitEmptyTrashBatch(
  canonical: string,
  imagesDir: string,
  mtimePath: string,
  entries: Array<{ id: string; dir: string; size: number }>,
  assertWritable: () => Promise<void>,
  onSliceCommitted?: (deletedIds: string[]) => void,
  onBeforeRemoveQuarantine?: (deletedIds: string[]) => void,
): Promise<{ deletedIds: string[]; reclaimedBytes: number }> {
  if (entries.length === 0) return { deletedIds: [], reclaimedBytes: 0 };

  const originalMtime = await readMtimeCached(mtimePath, canonical);
  const nextMtime = { ...originalMtime };
  const quarantineDir = join(imagesDir, `.trash-purge-${randomUUID()}.tmp`);
  const staged: Array<{ id: string; src: string; dst: string; size: number }> = [];
  let mtimeCommitted = false;
  try {
    await assertWritable();
    await mkdir(quarantineDir);
    for (const entry of entries) {
      const dst = join(quarantineDir, `${entry.id}.info`);
      await rename(entry.dir, dst);
      staged.push({ id: entry.id, src: entry.dir, dst, size: entry.size });
      delete nextMtime[entry.id];
    }
    if (typeof originalMtime.all === "number" && Number.isFinite(originalMtime.all)) {
      nextMtime.all = Math.max(0, originalMtime.all - staged.length);
    }
    await writeJsonAtomic(mtimePath, nextMtime);
    mtimeCommitted = true;
    const updated = await stat(mtimePath);
    mtimeCaches.set(canonical, { signature: `${updated.size}:${updated.mtimeMs}`, value: nextMtime });
  } catch (error) {
    mtimeCaches.delete(canonical);
    if (!mtimeCommitted) {
      let rollbackFailed = false;
      for (const entry of staged.reverse()) {
        try { await rename(entry.dst, entry.src); }
        catch { rollbackFailed = true; }
      }
      try { await rm(quarantineDir, { recursive: true, force: true }); } catch { /* Best-effort cleanup */ }
      if (rollbackFailed) throw new Error("清空回收站未完成且回滚失败，请刷新素材库检查");
      throw error;
    }
    const deletedIds = staged.map((entry) => entry.id);
    try { await rm(quarantineDir, { recursive: true, force: true }); } catch { /* Best-effort cleanup */ }
    throw new EmptyTrashPartialError("回收站索引已更新，但临时清理未完成，请刷新素材库检查", deletedIds);
  }

  const deletedIds = staged.map((entry) => entry.id);
  const reclaimedBytes = staged.reduce((sum, entry) => sum + entry.size, 0);
  try {
    onSliceCommitted?.(deletedIds);
  } catch (commitHookError) {
    try { await rm(quarantineDir, { recursive: true, force: true }); } catch { /* Best-effort cleanup */ }
    throw commitHookError;
  }

  onBeforeRemoveQuarantine?.(deletedIds);
  try {
    await rm(quarantineDir, { recursive: true, force: true });
  } catch {
    throw new EmptyTrashPartialError("回收站素材已移出索引，但部分临时文件清理失败，请刷新素材库检查", deletedIds);
  }
  return { deletedIds, reclaimedBytes };
}

/**
 * Permanently delete all soft-deleted items on disk (images/<id>.info) while Eagle is closed.
 * Uses a same-filesystem quarantine rename before committing mtime.json so a failed mtime write
 * can roll back every directory cleanly without irreversible filesystem/index divergence.
 */
export async function emptyTrashOffline(
  libraryRoot: string,
  assertWritable: () => Promise<void>,
  opts?: EmptyTrashOfflineOptions,
): Promise<{ deleted: number; deletedIds: string[] }> {
  const canonical = await validateLibraryRoot(libraryRoot);
  const imagesDir = join(canonical, "images");
  const mtimePath = join(canonical, "mtime.json");

  const useSliced = Boolean(
    opts &&
      (opts.sliceSize !== undefined ||
        opts.onProgress !== undefined ||
        opts.onSliceCommitted !== undefined ||
        opts.waitIfPaused !== undefined ||
        opts.isStopped !== undefined),
  );

  // Legacy single-batch atomic execution (preserves exact rollback semantics for callers without progress/control hooks).
  if (!useSliced) {
    return withLibraryLock(canonical, async () => {
      await assertWritable();
      const { items: trashed } = await collectTrashedItemsOnDisk(imagesDir, opts);
      if (trashed.length === 0) return { deleted: 0, deletedIds: [] };
      const { deletedIds } = await commitEmptyTrashBatch(canonical, imagesDir, mtimePath, trashed, assertWritable);
      return { deleted: deletedIds.length, deletedIds };
    });
  }

  await assertWritable();
  if (opts?.isStopped?.()) return { deleted: 0, deletedIds: [] };
  opts?.onProgress?.({
    phase: "scanning",
    processed: 0,
    total: opts?.candidateIds?.length ?? 0,
    deletedIds: [],
    reclaimedBytes: 0,
  });

  const scanned = await collectTrashedItemsOnDisk(imagesDir, opts);
  if (scanned.stopped || opts?.isStopped?.()) {
    return { deleted: 0, deletedIds: [] };
  }

  const trashed = scanned.items;
  const total = trashed.length;
  opts?.onProgress?.({
    phase: "deleting-records",
    processed: 0,
    total,
    deletedIds: [],
    reclaimedBytes: 0,
  });
  if (total === 0) return { deleted: 0, deletedIds: [] };

  const sliceSize = Math.max(1, Math.min(500, Math.trunc(opts?.sliceSize ?? 100)));
  const yieldMs = Math.max(0, Math.trunc(opts?.yieldMs ?? 15));
  const allDeletedIds: string[] = [];
  let totalReclaimedBytes = 0;
  let processed = 0;

  for (let offset = 0; offset < trashed.length; offset += sliceSize) {
    if (opts?.isStopped?.()) break;
    if (opts?.waitIfPaused) {
      const keepGoing = await opts.waitIfPaused();
      if (!keepGoing) break;
    }

    const slice = trashed.slice(offset, offset + sliceSize);
    const sliceResult = await withLibraryLock(canonical, async () => {
      await assertWritable();
      // Re-verify each slice entry on disk before quarantine so an item restored while paused survives.
      const rechecked = await Promise.all(slice.map((entry) => inspectTrashedCandidate(imagesDir, entry.id)));
      const verified = rechecked.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      if (verified.length === 0) {
        return { deletedIds: [] as string[], reclaimedBytes: 0 };
      }
      return commitEmptyTrashBatch(
        canonical,
        imagesDir,
        mtimePath,
        verified,
        assertWritable,
        opts?.onSliceCommitted,
        (sliceDeletedIds) => {
          opts?.onProgress?.({
            phase: "reclaiming-disk",
            processed,
            total,
            deletedIds: [...allDeletedIds, ...sliceDeletedIds],
            reclaimedBytes: totalReclaimedBytes,
          });
        },
      );
    });

    allDeletedIds.push(...sliceResult.deletedIds);
    totalReclaimedBytes += sliceResult.reclaimedBytes;
    processed += slice.length;
    opts?.onProgress?.({
      phase: "deleting-records",
      processed,
      total,
      deletedIds: [...allDeletedIds],
      reclaimedBytes: totalReclaimedBytes,
    });

    if (offset + sliceSize < trashed.length && !opts?.isStopped?.()) {
      if (yieldMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, yieldMs));
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  }

  return { deleted: allDeletedIds.length, deletedIds: allDeletedIds };
}

export interface MoveItemsOfflineParams {
  libraryRoot: string;
  itemIds: string[];
  /** Folder currently being viewed; null means "all images" (add only, remove nothing). */
  sourceFolderId: string | null;
  /** Destination folder; null means "root" which removes the source membership. */
  targetFolderId: string | null;
}

/**
 * Move items between folders while preserving Eagle's multi-folder membership.
 * The target membership is added, and only the explicit source membership is
 * removed. An "all images" drag (source null) only adds the target. Writes are
 * serialized by the library lock and rolled back if a later write fails.
 */
export async function moveItemsOffline(params: MoveItemsOfflineParams, assertWritable: () => Promise<void>): Promise<{ moved: number }> {
  const unique = [...new Set(params.itemIds)];
  if (unique.length === 0) return { moved: 0 };
  const canonical = await validateLibraryRoot(params.libraryRoot);
  return withLibraryLock(canonical, async () => {
    await assertWritable();
    const metadataPath = join(canonical, "metadata.json");
    const mtimePath = join(canonical, "mtime.json");
    const metadataResult = await readStableJson<LibraryMetadata>(metadataPath);
    if (metadataResult.state !== "ok" || !metadataResult.value || typeof metadataResult.value !== "object" || !Array.isArray(metadataResult.value.folders)) {
      throw new Error("素材库元数据无法读取");
    }
    const folders = metadataResult.value.folders;
    if (params.targetFolderId && !findFolder(folders, params.targetFolderId)) throw new Error("目标文件夹已不存在，请刷新后重试");
    if (params.sourceFolderId && !findFolder(folders, params.sourceFolderId)) throw new Error("来源文件夹已不存在，请刷新后重试");
    if (params.targetFolderId && params.targetFolderId === params.sourceFolderId) return { moved: 0 };

    const mtime = await readMtimeCached(mtimePath, canonical);
    const originalMtime = { ...mtime };
    const items = await Promise.all(unique.map(async (id) => {
      const path = join(canonical, "images", `${id}.info`, "metadata.json");
      const result = await readStableJson<EagleItem>(path);
      if (result.state !== "ok" || !result.value || typeof result.value !== "object" || result.value.id !== id) {
        throw new Error("素材已不存在，请刷新后重试");
      }
      return { path, item: result.value };
    }));
    if (params.sourceFolderId) {
      for (const { item } of items) {
        if (!(item.folders ?? []).includes(params.sourceFolderId)) throw new Error("素材不在来源文件夹，请刷新后重试");
      }
    }

    let marker = Date.now();
    for (const [key, value] of Object.entries(mtime)) if (key !== "all" && Number.isFinite(value)) marker = Math.max(marker, value);
    const changes: Array<{ path: string; before: EagleItem; after: EagleItem }> = [];
    for (const { path, item } of items) {
      const current = item.folders ?? [];
      let next = params.sourceFolderId ? current.filter((id) => id !== params.sourceFolderId) : [...current];
      if (params.targetFolderId && !next.includes(params.targetFolderId)) next = [...next, params.targetFolderId];
      const unchanged = next.length === current.length && next.every((id, index) => id === current[index]);
      if (unchanged) continue;
      changes.push({ path, before: item, after: { ...item, folders: next } });
    }
    if (changes.length === 0) return { moved: 0 };

    const written: typeof changes = [];
    let mtimeWriteAttempted = false;
    try {
      await assertWritable();
      for (const change of changes) {
        await writeJsonAtomic(change.path, change.after);
        written.push(change);
        mtime[change.before.id] = ++marker;
      }
      mtimeWriteAttempted = true;
      await writeJsonAtomic(mtimePath, mtime);
      mtimeCaches.delete(canonical);
      return { moved: changes.length };
    } catch (error) {
      mtimeCaches.delete(canonical);
      let rollbackFailed = false;
      for (const change of written) {
        try { await writeJsonAtomic(change.path, change.before); }
        catch { rollbackFailed = true; }
      }
      if (mtimeWriteAttempted) {
        try { await writeJsonAtomic(mtimePath, originalMtime); }
        catch { rollbackFailed = true; }
      }
      if (rollbackFailed) throw new Error("素材移动未完成且回滚失败，请刷新素材库检查；素材原文件未改动");
      throw error;
    }
  });
}

export interface MoveFolderOfflineParams {
  libraryRoot: string;
  folderId: string;
  /** New parent; null means the folder moves to the root level. */
  targetParentId: string | null;
}

/**
 * Reparent a folder while keeping its entire subtree. Rejects moving a folder
 * into itself or one of its descendants. Only metadata.json is rewritten; the
 * indexer picks up the parent change from the folder structure signature.
 */
export async function moveFolderOffline(params: MoveFolderOfflineParams, assertWritable: () => Promise<void>): Promise<void> {
  const canonical = await validateLibraryRoot(params.libraryRoot);
  await withLibraryLock(canonical, async () => {
    await assertWritable();
    const metadataPath = join(canonical, "metadata.json");
    const metadataResult = await readStableJson<LibraryMetadata>(metadataPath);
    if (metadataResult.state !== "ok" || !metadataResult.value || typeof metadataResult.value !== "object" || !Array.isArray(metadataResult.value.folders)) {
      throw new Error("素材库元数据无法读取");
    }
    const metadata = metadataResult.value;
    const target = findFolder(metadata.folders, params.folderId);
    if (!target) throw new Error("文件夹已不存在，请刷新后重试");
    if (params.targetParentId) {
      if (params.targetParentId === params.folderId) throw new Error("不能将文件夹移动到自身");
      if (!findFolder(metadata.folders, params.targetParentId)) throw new Error("目标文件夹已不存在，请刷新后重试");
      if (findFolder(target.children ?? [], params.targetParentId)) throw new Error("不能将文件夹移动到其子文件夹");
    }
    const currentParent = findParentId(metadata.folders, params.folderId) ?? null;
    if (currentParent === params.targetParentId) return;

    const originalMetadata = structuredClone(metadata);
    let detached: EagleFolder | null = null;
    const detach = (folders: EagleFolder[]): EagleFolder[] => folders.flatMap((folder) => {
      if (folder.id === params.folderId) { detached = folder; return []; }
      return [{ ...folder, children: detach(folder.children ?? []) }];
    });
    const pruned = detach(metadata.folders);
    if (!detached) throw new Error("文件夹已不存在，请刷新后重试");
    const moved: EagleFolder = { ...(detached as EagleFolder), modificationTime: Date.now() };
    if (params.targetParentId) {
      const insert = (folders: EagleFolder[]): EagleFolder[] => folders.map((folder) => {
        if (folder.id === params.targetParentId) return { ...folder, children: [...(folder.children ?? []), moved] };
        return { ...folder, children: insert(folder.children ?? []) };
      });
      metadata.folders = insert(pruned);
    } else {
      metadata.folders = [...pruned, moved];
    }
    metadata.modificationTime = Date.now();
    await assertWritable();
    let writeAttempted = false;
    try {
      writeAttempted = true;
      await writeJsonAtomic(metadataPath, metadata);
      mtimeCaches.delete(canonical);
    } catch (error) {
      if (writeAttempted) {
        try { await writeJsonAtomic(metadataPath, originalMetadata); }
        catch { throw new Error("文件夹移动未完成且回滚失败，请刷新素材库检查"); }
      }
      throw error;
    }
  });
}

export interface RenameFolderOfflineParams {
  libraryRoot: string;
  folderId: string;
  name: string;
}

export async function createFolderOffline(
  root: string,
  parentId: string | null,
  name: string,
  assertWritable: () => Promise<void>,
) {
  const canonical = await validateLibraryRoot(root);
  return withLibraryLock(canonical, async () => {
    await assertWritable();
    const path = join(canonical, "metadata.json");
    const result = await readStableJson<LibraryMetadata>(path);
    if (result.state !== "ok" || !Array.isArray(result.value?.folders)) throw new Error("素材库元数据无法读取");
    const parent = findFolder(result.value.folders, parentId);
    if (parentId && !parent) throw new Error("父文件夹不存在");
    const siblings = parent ? (parent.children ??= []) : result.value.folders;
    if (siblings.some((f) => f.name === name)) throw new Error("同名文件夹已存在");
    const id = eagleId();
    const modificationTime = Date.now();
    siblings.push({ id, name, children: [], modificationTime });
    result.value.modificationTime = modificationTime;
    await assertWritable();
    await writeJsonAtomic(path, result.value);
    mtimeCaches.delete(canonical);
    return id;
  });
}
/** Rename a folder in metadata.json while preserving its id, children, and metadata. */
export async function renameFolderOffline(params: RenameFolderOfflineParams, assertWritable: () => Promise<void>): Promise<void> {
  const nextName = params.name.trim();
  if (!nextName || nextName.length > 200 || /[\r\n\0]/.test(nextName)) {
    throw new Error("文件夹名称无效");
  }
  const canonical = await validateLibraryRoot(params.libraryRoot);
  await withLibraryLock(canonical, async () => {
    await assertWritable();
    const metadataPath = join(canonical, "metadata.json");
    const metadataResult = await readStableJson<LibraryMetadata>(metadataPath);
    if (metadataResult.state !== "ok" || !metadataResult.value || typeof metadataResult.value !== "object" || !Array.isArray(metadataResult.value.folders)) {
      throw new Error("素材库元数据无法读取");
    }
    const metadata = metadataResult.value;
    const target = findFolder(metadata.folders, params.folderId);
    if (!target) throw new Error("文件夹已不存在，请刷新后重试");
    if (target.name === nextName) return;

    const originalMetadata = structuredClone(metadata);
    const now = Date.now();
    const rename = (folders: EagleFolder[]): EagleFolder[] => folders.map((folder) => {
      if (folder.id === params.folderId) {
        return { ...folder, name: nextName, modificationTime: now };
      }
      return { ...folder, children: rename(folder.children ?? []) };
    });
    metadata.folders = rename(metadata.folders);
    metadata.modificationTime = now;
    await assertWritable();
    let writeAttempted = false;
    try {
      writeAttempted = true;
      await writeJsonAtomic(metadataPath, metadata);
      mtimeCaches.delete(canonical);
    } catch (error) {
      if (writeAttempted) {
        try { await writeJsonAtomic(metadataPath, originalMetadata); }
        catch { throw new Error("文件夹重命名未完成且回滚失败，请刷新素材库检查"); }
      }
      throw error;
    }
  });
}

import { mergeSource } from "./source-provenance.js";

export interface OfflineItemMetadataPatch {
  strategy?: "fill" | "overwrite";
  id: string;
  tags?: string[];
  addTags?: string[];
  removeTags?: string[];
  replaceTag?: { from: string; to: string };
  annotation?: string;
  annotationMode?: "replace" | "append";
  sourceUrl?: string;
  provenance?: import("./source-provenance.js").SourceProvenance;
  rating?: number;
}

export interface OfflineItemMetadataResult {
  id: string;
  tags: string[];
  annotation: string;
  sourceUrl: string;
  provenance?: import("./source-provenance.js").SourceProvenance;
  rating: number;
  modificationTime: number;
  changedFields?: {
    tags: boolean;
    annotation: boolean;
    sourceUrl: boolean;
    rating: boolean;
  };
}

export function applyItemMetadataPatch(
  current: { tags: string[]; annotation: string; sourceUrl: string; rating: number },
  patch: OfflineItemMetadataPatch,
): { tags: string[]; annotation: string; sourceUrl: string; rating: number } {
  let nextTags: string[];
  if (patch.tags !== undefined) {
    nextTags = [...patch.tags];
  } else {
    const removeSet = new Set((patch.removeTags ?? []).map((tag) => normalizeTag(tag)).filter(Boolean));
    const fromNorm = patch.replaceTag ? normalizeTag(patch.replaceTag.from) : "";
    const seen = new Set<string>();
    nextTags = [];
    for (const raw of current.tags) {
      const replaced = fromNorm && normalizeTag(raw) === fromNorm ? patch.replaceTag!.to : raw;
      const norm = normalizeTag(replaced);
      if (!norm || removeSet.has(norm) || seen.has(norm)) continue;
      seen.add(norm);
      nextTags.push(replaced);
    }
    for (const raw of patch.addTags ?? []) {
      const norm = normalizeTag(raw);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      nextTags.push(raw);
    }
  }
  if (nextTags.length > 200) {
    throw new Error("单个素材最多允许 200 个标签");
  }

  let nextAnnotation = current.annotation;
  if (patch.annotation !== undefined) {
    if (patch.annotationMode === "append") {
      nextAnnotation = current.annotation ? `${current.annotation}\n${patch.annotation}` : patch.annotation;
    } else {
      nextAnnotation = patch.annotation;
    }
    if (nextAnnotation.length > 20_000) {
      throw new Error("备注长度超过 20000 字符上限");
    }
  }

  const nextSourceUrl = patch.sourceUrl !== undefined ? patch.sourceUrl : current.sourceUrl;
  const nextRating = patch.rating !== undefined
    ? Math.max(0, Math.min(5, Math.round(patch.rating)))
    : Math.max(0, Math.min(5, Math.round(current.rating)));

  return {
    tags: nextTags,
    annotation: nextAnnotation,
    sourceUrl: nextSourceUrl,
    rating: nextRating,
  };
}

/** Update only patched metadata fields directly against fresh on-disk Eagle metadata files. */
export async function updateItemsMetadataOffline(
  libraryRoot: string,
  patches: OfflineItemMetadataPatch[],
  assertActive: () => void,
): Promise<OfflineItemMetadataResult[]> {
  if (patches.length === 0) return [];
  const canonical = await validateLibraryRoot(libraryRoot);
  return withLibraryLock(canonical, async () => {
    assertActive();
    const mtimePath = join(canonical, "mtime.json");
    const mtime = await readMtimeCached(mtimePath, canonical);
    const originalMtime = { ...mtime };

    const loaded = await Promise.all(patches.map(async (patch) => {
      const path = join(canonical, "images", `${patch.id}.info`, "metadata.json");
      const result = await readStableJson<EagleItem>(path);
      if (result.state !== "ok" || !result.value || typeof result.value !== "object" || result.value.id !== patch.id) {
        throw new Error("素材已不存在，请刷新后重试");
      }
      return { path, before: result.value, patch };
    }));

    let marker = Date.now();
    for (const [key, value] of Object.entries(mtime)) {
      if (key !== "all" && Number.isFinite(value)) marker = Math.max(marker, value);
    }

    const changes: Array<{ path: string; before: EagleItem; after: EagleItem; result: OfflineItemMetadataResult }> = [];
    for (const { path, before, patch } of loaded) {
      const currentRating = typeof before.star === "number" && Number.isFinite(before.star)
        ? Math.max(0, Math.min(5, Math.round(before.star)))
        : (before.star ? 1 : 0);
      const merged = applyItemMetadataPatch({
        tags: Array.isArray(before.tags) ? before.tags.filter((tag): tag is string => typeof tag === "string") : [],
        annotation: typeof before.annotation === "string" ? before.annotation : "",
        sourceUrl: typeof before.url === "string" ? before.url : "",
        rating: currentRating,
      }, patch);
      const nextTime = ++marker;
      const source = mergeSource(before.url ?? "", before.provenance, patch);
      if (patch.strategy && !source.changed && patch.tags === undefined && patch.addTags === undefined &&
          patch.removeTags === undefined && patch.replaceTag === undefined && patch.annotation === undefined &&
          patch.rating === undefined) continue;
      const provenance = patch.provenance ? source.provenance : before.provenance;
      const after: EagleItem = {
        ...before,
        tags: merged.tags,
        annotation: merged.annotation,
        url: source.sourceUrl,
        provenance,
        star: merged.rating,
        modificationTime: nextTime,
        lastModified: nextTime,
      };
      changes.push({
        path,
        before,
        after,
        result: {
          id: patch.id,
          tags: merged.tags,
          annotation: merged.annotation,
          sourceUrl: source.sourceUrl,
          provenance,
          rating: merged.rating,
          modificationTime: nextTime,
        },
      });
    }

    if (!changes.length) return [];
    const written: typeof changes = [];
    let mtimeWriteAttempted = false;
    try {
      assertActive();
      for (const change of changes) {
        assertActive();
        await writeJsonAtomic(change.path, change.after);
        written.push(change);
        mtime[change.before.id] = change.result.modificationTime;
      }
      mtimeWriteAttempted = true;
      await writeJsonAtomic(mtimePath, mtime);
      const updated = await stat(mtimePath);
      mtimeCaches.set(canonical, { signature: `${updated.size}:${updated.mtimeMs}`, value: mtime });
      return changes.map((change) => change.result);
    } catch (error) {
      mtimeCaches.delete(canonical);
      let rollbackFailed = false;
      for (const change of written) {
        try { await writeJsonAtomic(change.path, change.before); }
        catch { rollbackFailed = true; }
      }
      if (mtimeWriteAttempted) {
        try { await writeJsonAtomic(mtimePath, originalMtime); }
        catch { rollbackFailed = true; }
      }
      if (rollbackFailed) throw new Error("素材信息更新未完成且回滚失败，请刷新素材库检查");
      throw error;
    }
  });
}

function normalizeTagGroupsList(raw: unknown): EagleTagGroup[] {
  if (!Array.isArray(raw)) return [];
  const groups: EagleTagGroup[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const id = Reflect.get(entry, "id");
    const name = Reflect.get(entry, "name");
    const tags = Reflect.get(entry, "tags");
    const color = Reflect.get(entry, "color");
    if (typeof id !== "string" || !id || typeof name !== "string" || !name.trim()) continue;
    const cleanTags = Array.isArray(tags)
      ? [...new Set(tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.trim()).filter(Boolean))]
      : [];
    groups.push({
      id,
      name: name.trim(),
      tags: cleanTags,
      ...(typeof color === "string" && color.trim() ? { color: color.trim() } : {}),
    });
  }
  return groups;
}

export function createTagGroupId(): string {
  return eagleId();
}

export async function readTagGroupsOffline(libraryRoot: string): Promise<EagleTagGroup[]> {
  try {
    const canonical = await validateLibraryRoot(libraryRoot);
    const result = await readStableJson<LibraryMetadata>(join(canonical, "metadata.json"));
    if (result.state !== "ok" || !result.value || typeof result.value !== "object") return [];
    return normalizeTagGroupsList(result.value.tagsGroups);
  } catch {
    return [];
  }
}

export async function mutateTagGroupsOffline(
  libraryRoot: string,
  mutator: (groups: EagleTagGroup[]) => EagleTagGroup[],
  assertWritable: () => Promise<void>,
): Promise<EagleTagGroup[]> {
  const canonical = await validateLibraryRoot(libraryRoot);
  return withLibraryLock(canonical, async () => {
    await assertWritable();
    const metadataPath = join(canonical, "metadata.json");
    const metadataResult = await readStableJson<LibraryMetadata>(metadataPath);
    if (metadataResult.state !== "ok" || !metadataResult.value || typeof metadataResult.value !== "object" || !Array.isArray(metadataResult.value.folders)) {
      throw new Error("素材库元数据无法读取");
    }
    const metadata = metadataResult.value;
    const originalMetadata = structuredClone(metadata);
    const currentGroups = normalizeTagGroupsList(metadata.tagsGroups);
    const nextGroups = mutator(currentGroups);
    metadata.tagsGroups = nextGroups;
    metadata.modificationTime = Date.now();
    await assertWritable();
    let writeAttempted = false;
    try {
      writeAttempted = true;
      await writeJsonAtomic(metadataPath, metadata);
      return nextGroups;
    } catch (error) {
      if (writeAttempted) {
        try { await writeJsonAtomic(metadataPath, originalMetadata); }
        catch { throw new Error("标签群组更新未完成且回滚失败，请刷新素材库检查"); }
      }
      throw error;
    }
  });
}


/** Copy originals into new .info directories. Never move or rewrite the source. */
export async function copyIntoEagle(
  root: string,
  folders: Array<{ id: string; name: string; parent: string | null; metadata?: EagleFolder }>,
  assets: Array<{ item: EagleItem; path: string; thumbnail?: string }>,
  assertWritable: () => Promise<void>,
): Promise<void> {
  await withLibraryLock(root, async () => {
    const metadataPath = join(root, "metadata.json");
    const mtimePath = join(root, "mtime.json");
    const images = join(root, "images");
    const result = await readStableJson<LibraryMetadata>(metadataPath);
    if (result.state !== "ok" || !Array.isArray(result.value.folders)) throw new Error("目标库元数据无法读取");
    const metadata = result.value;
    const mtime = await readMtimeCached(mtimePath, root);
    const nodes = new Map<string, EagleFolder>();
    function collect(children: EagleFolder[]) {
      for (const node of children) {
        nodes.set(node.id, node);
        collect(node.children ?? []);
      }
    }
    collect(metadata.folders);
    let changed = false;
    for (const folder of folders) {
      if (nodes.has(folder.id)) continue;
      const node = { ...folder.metadata, id: folder.id, name: folder.name, children: [] };
      const parent = folder.parent ? nodes.get(folder.parent) : null;
      if (folder.parent && !parent) throw new Error("上级文件夹已变化，请重新预览");
      (parent ? (parent.children ??= []) : metadata.folders).push(node);
      nodes.set(node.id, node);
      changed = true;
    }
    await assertWritable();
    if (changed) await writeJsonAtomic(metadataPath, { ...metadata, modificationTime: Date.now() });
    let stamp = Date.now();
    for (const [key, value] of Object.entries(mtime)) if (key !== "all" && value > stamp) stamp = value;
    for (let offset = 0; offset < assets.length; offset += 256) {
      const batch = assets.slice(offset, offset + 256);
      const stage = join(images, `.transfer-${randomUUID()}`);
      await mkdir(stage);
      const published: string[] = [];
      try {
        for (const { item, path, thumbnail } of batch) {
          if (!/^[\w-]{1,128}$/.test(item.id) || item.id === "all" || !/^[a-z0-9_-]+$/i.test(item.ext)) throw new Error("素材 ID 或扩展名不合法");
          const dir = join(stage, item.id + ".info");
          await mkdir(dir);
          const stem = item.name.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_").slice(0, 150).replace(/[. ]+$/, "") || item.id;
          const name = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem) || (stem.toLowerCase() === "metadata" && item.ext.toLowerCase() === "json") ? "_" + stem : stem;
          await copyFile(path, join(dir, name + "." + item.ext));
          if (thumbnail) await copyFile(thumbnail, join(dir, name + "_thumbnail" + extname(thumbnail)));
          await writeJsonAtomic(join(dir, "metadata.json"), {
            ...item, name, originalPath: undefined, thumbnailPath: undefined, hasThumbnail: Boolean(thumbnail), isDeleted: false,
          });
        }
        await assertWritable();
        for (const { item } of batch) {
          const leaf = item.id + ".info";
          await rename(join(stage, leaf), join(images, leaf));
          published.push(leaf);
          mtime[item.id] = ++stamp;
        }
        mtime.all = (Number(mtime.all) || 0) + published.length;
        await writeJsonAtomic(mtimePath, mtime);
        mtimeCaches.delete(root);
      } catch (error) {
        for (const leaf of published) await rename(join(images, leaf), join(stage, leaf));
        throw error;
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    }
  });
}
