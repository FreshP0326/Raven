import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";
import type { LibraryProfile, LibraryProfileStore } from "./library-profiles.js";
import { VaultOwnerLock } from "./vault/index.js";

function contains(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return !suffix || (!suffix.startsWith(".." + sep) && suffix !== ".." && !isAbsolute(suffix));
}

export async function recycleLibrary(
  store: LibraryProfileStore, profile: LibraryProfile, eagleApiUrl?: string,
  recycle: (path: string) => Promise<void> = desktopTrash,
): Promise<void> {
  const path = profile.path;
  if (!path || profile.id === store.getActive().id) throw new Error("请先停用素材库");
  const vault = profile.engine === "vault-v1";
  if (dirname(path) === path || path.startsWith("\\\\") || !(vault ? /\.vault$/i : /\.library$/i).test(path) ||
      (await lstat(path)).isSymbolicLink() || relative(path, await realpath(path)) !== "") {
    throw new Error("仅支持本机原始 .library 或 .vault 目录，不能删除链接或重定向路径");
  }
  if (contains(path, dirname(store.registryPath)) || contains(path, process.cwd()) ||
      store.list().some(p => p.id !== profile.id && p.path && (contains(path, p.path) || contains(p.path, path)))) {
    throw new Error("目录与另一个素材库或程序目录重叠，请仅移除关联");
  }
  const check = await store.validatePath(path);
  if (!check.valid || check.engine !== profile.engine || !check.identity) throw new Error("无法核实素材库，已取消删除");
  if (vault) {
    if (!profile.vaultId || check.vaultId !== profile.vaultId || (check.vaultEpoch ?? 0) < (profile.maxKnownEpoch ?? 0)) {
      throw new Error("Vault 身份或版本不匹配");
    }
    const lock = await VaultOwnerLock.acquire(path);
    lock.release();
  } else {
    const expected = profile.identity;
    if (expected.itemSentinels.length ? await store.matchExpectedIdentity(path, expected) !== "same"
      : check.identity.itemSentinels.length || JSON.stringify(expected.folderSentinels) !== JSON.stringify(check.identity.folderSentinels)) {
      throw new Error("无法确认是原 Eagle 素材库，请仅移除关联");
    }
    if (eagleApiUrl) {
      const running = await fetch(eagleApiUrl + "/api/library/info", { signal: AbortSignal.timeout(2000) })
        .then(() => true).catch((error: unknown) => (error as { cause?: { code?: string } }).cause?.code !== "ECONNREFUSED");
      if (running) throw new Error("请先退出 Eagle，再删除素材库");
    }
  }
  if (store.get(profile.id)?.path !== path || relative(path, await realpath(path)) !== "") throw new Error("素材库路径已改变");
  await recycle(path);
}

async function desktopTrash(path: string): Promise<void> {
  if (process.env.RAVEN_DESKTOP_IPC !== "1" || !process.send || !process.connected) throw new Error("请使用本机桌面版启动服务后再删除素材库");
  const id = randomUUID();
  await new Promise<void>((resolveTrash, reject) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      process.off("message", receive);
      if (ok) resolveTrash();
      else reject(new Error("未能确认移入系统回收站，请检查目录和文件占用情况"));
    };
    const receive = (message: { type?: string; id?: string; ok?: boolean }) => {
      if (message?.type === "trash-library-result" && message.id === id) finish(message.ok === true);
    };
    const timer = setTimeout(() => finish(false), 120_000);
    process.on("message", receive);
    process.send?.({ type: "trash-library", path, id }, (error: Error | null) => { if (error) finish(false); });
  });
}
