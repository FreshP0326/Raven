import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, statSync } from "node:fs";
import { chmod, mkdir, open, rename, stat, statfs, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface PlatformDurabilityCapabilities {
  platform: NodeJS.Platform;
  dirSyncSupported: boolean;
  notes: string;
}

export function getPlatformDurabilityCapabilities(): PlatformDurabilityCapabilities {
  if (process.platform === "win32") {
    return {
      platform: "win32",
      dirSyncSupported: false,
      notes:
        "Windows non-privileged Node.js flushes file payloads via FlushFileBuffers(fd) and SQLite synchronous=FULL, " +
        "but cannot invoke POSIX fsync(dir) on directory handles; sudden hardware power-loss rename durability " +
        "is bounded by NTFS metadata journal flush and mitigated via staging/publish-* startup replay.",
    };
  }
  return {
    platform: process.platform,
    dirSyncSupported: true,
    notes: "POSIX directory fsync enabled via open(dir, O_RDONLY) + fsync(fd).",
  };
}

function getErrnoCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : null;
}

/**
 * Synchronize parent directory entry metadata.
 * - POSIX: open(O_RDONLY) -> sync() -> close(). Only EINVAL/EROFS/EBADF (non-syncable fs) are ignored; other errors propagate.
 * - Windows: explicit no-op (non-privileged Win32 does not support FlushFileBuffers on directory handles).
 */
export async function syncParentDir(dirPath: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(dirPath, fsConstants.O_RDONLY);
    await handle.sync();
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "EINVAL" || code === "EROFS" || code === "EISDIR") {
      return;
    }
    throw error;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

async function clearWindowsReadOnly(targetPath: string): Promise<void> {
  if (process.platform !== "win32") return;
  try {
    await chmod(targetPath, 0o666);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * Primitive 1: durableWriteFile
 * Same-directory temp file -> write -> fsync(fd) -> close -> Windows read-only chmod if needed -> atomic rename -> syncParentDir.
 */
export async function durableWriteFile(targetPath: string, data: string | Buffer): Promise<void> {
  const absTarget = resolve(targetPath);
  const parentDir = dirname(absTarget);
  await mkdir(parentDir, { recursive: true });
  const tempPath = join(parentDir, `.${randomUUID()}.tmp`);
  const payload = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tempPath, "wx");
    await handle.writeFile(payload);
    await handle.sync();
    await handle.close();
    handle = null;

    if (process.platform === "win32" && existsSync(absTarget)) {
      await clearWindowsReadOnly(absTarget);
    }
    await rename(tempPath, absTarget);
    await syncParentDir(parentDir);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

/**
 * Primitive 2: durableRename
 * Precondition: srcPath payload is already fsync'd on the same volume.
 */
export async function durableRename(srcPath: string, dstPath: string, opts?: { setReadOnlyPosix?: boolean }): Promise<void> {
  const absSrc = resolve(srcPath);
  const absDst = resolve(dstPath);
  const srcDir = dirname(absSrc);
  const dstDir = dirname(absDst);
  await mkdir(dstDir, { recursive: true });

  if (process.platform === "win32" && existsSync(absDst)) {
    await clearWindowsReadOnly(absDst);
  }
  await rename(absSrc, absDst);
  if (opts?.setReadOnlyPosix && process.platform !== "win32") {
    await chmod(absDst, 0o444);
  }
  await syncParentDir(dstDir);
  if (srcDir !== dstDir) {
    await syncParentDir(srcDir);
  }
}

/**
 * Primitive 3: durableUnlink
 * Handles Windows 0o444 read-only files cleanly; optional ignoreMissing for idempotent cleanup.
 */
export async function durableUnlink(targetPath: string, opts?: { ignoreMissing?: boolean }): Promise<boolean> {
  const absTarget = resolve(targetPath);
  try {
    try {
      await unlink(absTarget);
    } catch (error) {
      const code = getErrnoCode(error);
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        await clearWindowsReadOnly(absTarget);
        await unlink(absTarget);
      } else {
        throw error;
      }
    }
    await syncParentDir(dirname(absTarget));
    return true;
  } catch (error) {
    if (opts?.ignoreMissing && getErrnoCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/**
 * Primitive 4: durableReplaceDatabase
 * Precondition: ALL SQLite handles to oldDbPath are closed and no non-empty -wal/-shm sidecars remain.
 * Step 1: Rename oldDbPath -> backupPath (old DB remains 100% intact on disk).
 * Step 2: Rename newDbPath -> oldDbPath.
 */
export async function durableReplaceDatabase(
  oldDbPath: string,
  backupPath: string,
  newDbPath: string,
): Promise<void> {
  const absOld = resolve(oldDbPath);
  const absBackup = resolve(backupPath);
  const absNew = resolve(newDbPath);

  const walPath = `${absOld}-wal`;
  const shmPath = `${absOld}-shm`;
  if (existsSync(shmPath)) {
    throw new Error(`Refusing database replacement while SHM sidecar exists: ${shmPath}`);
  }
  if (existsSync(walPath)) {
    const walStat = statSync(walPath);
    if (walStat.size > 0) {
      throw new Error(`Refusing database replacement while non-empty WAL exists (${walStat.size} bytes): ${walPath}`);
    }
    await durableUnlink(walPath, { ignoreMissing: true });
  }

  if (existsSync(absOld)) {
    await durableRename(absOld, absBackup);
  }
  await durableRename(absNew, absOld);
}

export async function fsyncFile(filePath: string): Promise<void> {
  const handle = await open(resolve(filePath), "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function computeFileStatSig(filePath: string): Promise<string> {
  const s = await stat(filePath);
  return `${s.size}:${Math.trunc(s.mtimeMs)}:${s.ino}`;
}

export async function getAvailableDiskBytes(targetDir: string): Promise<number> {
  const info = await statfs(targetDir);
  return Number(info.bavail) * Number(info.bsize);
}
