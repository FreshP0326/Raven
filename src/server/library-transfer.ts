import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import type { LibraryEngineManager } from "./library-engine-manager.js";
import type { LibraryProfile, LibraryProfileStore } from "./library-profiles.js";
import { isConnectionRefused } from "./import-service.js";
import { copyIntoEagle } from "./offline-import.js";
import { readStableJson } from "./stable-json.js";
import type { EagleFolder, EagleItem, LibraryMetadata } from "./types.js";
import { readVaultTransfer, VaultApplicationService } from "./vault/index.js";

type Folder = { id: string; name: string; parent: string | null; metadata?: EagleFolder };
type Asset = { item: EagleItem; path: string; thumbnail?: string };
interface Catalog { folders: Folder[]; items: Map<string, Asset>; existing: Set<string> }
export type TransferSelection = { kind: "merge" } | { kind: "items"; ids: string[] } | { kind: "folder"; folderId: string };
export interface TransferRequest {
  activeId: string;
  otherId: string;
  selection: TransferSelection;
  confirmation?: string;
}

async function checkedPath(root: string, path: string) {
  if (relative(root, await realpath(path)) !== relative(root, path)) throw new Error("素材库内不允许使用链接路径");
  return path;
}

async function readEagle(root: string, targetOnly: boolean, ids?: Set<string>): Promise<Catalog> {
  const images = await checkedPath(root, join(root, "images"));
  const metadata = await readStableJson<LibraryMetadata>(join(root, "metadata.json"));
  if (metadata.state !== "ok") throw new Error("无法读取文件夹");
  const folders: Folder[] = [];
  function visit(nodes: EagleFolder[], parent: string | null) {
    for (const node of nodes) {
      const { children, ...data } = node;
      folders.push({ id: node.id, name: node.name, parent, metadata: data });
      visit(children ?? [], node.id);
    }
  }
  visit(metadata.value.folders, null);
  const existing = new Set<string>();
  const items = new Map<string, Asset>();
  const names = ids ? [...ids].map(id => id + ".info") : await readdir(images);
  async function readItem(name: string) {
    if (!name.endsWith(".info")) return;
    const id = name.slice(0, -5);
    if (!/^[\w-]{1,128}$/.test(id)) throw new Error("素材 ID 不合法");
    if (targetOnly) { existing.add(id); return; }
    const dir = await checkedPath(root, join(images, name));
    const result = await readStableJson<EagleItem>(await checkedPath(root, join(dir, "metadata.json")));
    if (result.state !== "ok" || result.value.id !== id) throw new Error(`素材元数据异常 · ${id}`);
    if (!result.value.isDeleted) items.set(id, { item: result.value, path: dir });
  }
  for (let offset = 0; offset < names.length; offset += 16) {
    await Promise.all(names.slice(offset, offset + 16).map(readItem));
  }
  return { folders, items, existing };
}

async function resolveOriginal(root: string, asset: Asset, eagle: boolean) {
  if (eagle) {
    const dir = asset.path;
    const files = (await readdir(dir, { withFileTypes: true })).filter(f => f.isFile()).map(f => f.name);
    const exact = (asset.item.name + "." + asset.item.ext).toLowerCase();
    const isThumb = /_thumbnail\.(png|jpe?g|webp|gif|bmp)$/i;
    const candidates = files.filter(f => f !== "metadata.json" && extname(f).toLowerCase() === "." + asset.item.ext.toLowerCase());
    const original = candidates.find(f => f.toLowerCase() === exact) ?? candidates.find(f => !isThumb.test(f));
    if (!original) throw new Error(`找不到原件 · ${asset.item.name}`);
    asset.path = join(dir, original);
    const thumb = files.find(f => f !== original && isThumb.test(f));
    if (thumb) asset.thumbnail = join(dir, thumb);
  }
  const info = await stat(await checkedPath(root, asset.path));
  if (!info.isFile() || (asset.item.size && asset.item.size !== info.size)) throw new Error(`原件异常 · ${asset.item.name}`);
}

async function catalog(profile: LibraryProfile, root: string, target: boolean, ids?: Set<string>): Promise<Catalog> {
  if (profile.engine === "eagle") return readEagle(root, target, ids);
  await checkedPath(root, join(root, "library.db"));
  return readVaultTransfer(root, target, ids);
}

async function writeVault(engine: LibraryEngineManager, profiles: LibraryProfileStore, target: LibraryProfile,
  root: string, folders: Folder[], assets: Asset[]) {
  const external = target.id !== engine.getActiveProfile().id;
  const vault = external ? new VaultApplicationService({
    backupsParentDir: engine.getBackupsParentDir(), epochStore: profiles,
    bypassFreeSpaceCheck: engine.shouldBypassFreeSpaceCheck(), readPoolSize: 1,
  }) : engine.getVaultService();
  if (!vault) throw new Error("当前 Vault 未挂载");
  if (external) await vault.mount(root);
  try {
    if (relative(root, vault.getCanonicalVaultRoot())) throw new Error("目标库路径已变化");
    await vault.importFoldersBatch(folders.map(({ id, name, parent }, orderIndex) => ({ uid: id, name, parentUid: parent, orderIndex })));
    const batch: Parameters<VaultApplicationService["commitAssetsBatch"]>[0] = [];
    for (const { item, path } of assets) {
      const prepared = await vault.prepareObjectForBatch(path, { transferMode: "copy" });
      batch.push({ prepared, input: {
        uid: item.id, sourcePath: path, name: item.name, ext: item.ext, tags: item.tags,
        folderUids: item.folders, width: item.width, height: item.height, annotation: item.annotation,
        btime: item.btime, mtime: item.mtime, modificationTime: item.modificationTime,
        palettes: item.palettes, star: Number(item.star ?? 0), sourceUrl: item.url, provenance: item.provenance,
      } });
      if (batch.length === 256) {
        await vault.commitAssetsBatch(batch);
        batch.length = 0;
      }
    }
    if (batch.length) await vault.commitAssetsBatch(batch);
  } finally {
    if (external) await vault.safeEject();
  }
}

export async function transferLibrary(profiles: LibraryProfileStore, engine: LibraryEngineManager, body: TransferRequest,
  eagleApiUrl?: string, refresh?: () => Promise<boolean>) {
  const active = engine.getActiveProfile();
  const other = profiles.get(body?.otherId);
  const selection = body?.selection;
  if (!active.path || active.id !== body?.activeId || !other?.path || active.id === other.id) throw new Error("请重新选择素材库");
  if (!selection || !["merge", "items", "folder"].includes(selection.kind)) throw new Error("操作无效");
  if (selection.kind === "items" && (!Array.isArray(selection.ids) || !selection.ids.length ||
    selection.ids.some(id => typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)))) throw new Error("素材选择无效");
  const [from, to] = selection.kind === "merge" ? [other, active] : [active, other];
  const [source, target] = await Promise.all([from, to].map(async profile => {
    const check = await profiles.validatePath(profile.path!, false);
    if (!check.valid || !check.path || check.engine !== profile.engine || (profile.vaultId && profile.vaultId !== check.vaultId))
      throw new Error("素材库路径或身份已变化，请检查设置");
    return check.path;
  }));
  if (!relative(source, target) || (from.vaultId && from.vaultId === to.vaultId)) throw new Error("不能选择同一个库");
  const ids = selection.kind === "items" ? new Set(selection.ids) : undefined;
  const src = await catalog(from, source, false, ids);
  const dest = await catalog(to, target, true);
  if (ids && ids.size !== src.items.size) throw new Error("所选素材已变化，请重新选择");
  const wanted = new Set<string>();
  const byId = new Map(src.folders.map(f => [f.id, f]));
  if (selection.kind === "folder") {
    if (!byId.has(selection.folderId)) throw new Error("来源文件夹不存在");
    wanted.add(selection.folderId);
    for (const f of src.folders) if (f.parent && wanted.has(f.parent)) wanted.add(f.id);
  }
  const assets: Asset[] = [];
  let skipped = 0;
  for (const [id, asset] of src.items) {
    const folders = asset.item.folders ?? [];
    if (selection.kind === "folder" && !folders.some(f => wanted.has(f))) continue;
    if (dest.existing.has(id)) { skipped++; continue; }
    if (ids) for (const folder of folders) {
      let node = byId.get(folder);
      while (node && !wanted.has(node.id)) {
        wanted.add(node.id);
        node = node.parent ? byId.get(node.parent) : undefined;
      }
    }
    asset.item.folders = folders.filter(f => byId.has(f) && (selection.kind !== "folder" || wanted.has(f)));
    assets.push(asset);
  }
  const existingFolders = new Set(dest.folders.map(f => f.id));
  const folders = src.folders.filter(f => (selection.kind === "merge" || wanted.has(f.id)) && !existingFolders.has(f.id))
    .map(f => selection.kind === "folder" && f.id === selection.folderId ? { ...f, parent: null } : f);
  const hash = createHash("sha256").update(JSON.stringify([source, target, selection, folders, skipped]));
  // Parallel reads can finish in a different order between preview and confirmation.
  assets.sort((a, b) => a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0);
  for (const a of assets) hash.update(JSON.stringify([a.item, a.path]));
  const confirmation = hash.digest("hex");
  const summary = { added: assets.length, skipped, folders: folders.length, confirmation };
  if (body.confirmation === undefined) return summary;
  if (confirmation !== body.confirmation) throw new Error("素材库内容已变化，请重新预览");
  if (!assets.length && !folders.length) return summary;
  for (let offset = 0; offset < assets.length; offset += 16) {
    await Promise.all(assets.slice(offset, offset + 16).map(asset => resolveOriginal(source, asset, from.engine === "eagle")));
  }
  if (to.engine === "vault-v1") {
    await writeVault(engine, profiles, to, target, folders, assets);
  } else {
    await copyIntoEagle(target, folders, assets, async () => {
      if (!eagleApiUrl) throw new Error("未配置 Eagle 服务地址");
      try {
        await fetch(eagleApiUrl + "/api/library/info", { signal: AbortSignal.timeout(5000) });
      } catch (error) {
        if (isConnectionRefused(error)) return;
        throw new Error("无法确认 Eagle 已关闭");
      }
      throw new Error("写入前请先关闭 Eagle 桌面端");
    });
    if (to === active && refresh && !await refresh()) throw new Error("已写入，请在设置中同步索引");
  }
  return summary;
}
