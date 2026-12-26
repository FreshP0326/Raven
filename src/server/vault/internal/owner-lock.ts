import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { durableRename } from "./portability-fs.js";

export class VaultOwnerLockError extends Error {
  constructor(
    public readonly code:
      | "VAULT_ALREADY_MOUNTED"
      | "VAULT_OWNER_LOCK_CORRUPT"
      | "VAULT_UNSAFE_PATH"
      | "VAULT_LOCK_RELEASE_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "VaultOwnerLockError";
  }
}

const activeLocksInProcess = new Set<string>();

/**
 * Enforce path & medium safety gates before mounting.
 * Rejects UNC network paths and resolves canonical realpath.
 */
export async function validateAndCanonicalizeVaultRoot(
  vaultPath: string,
  opts?: { createIfMissing?: boolean },
): Promise<string> {
  const trimmed = vaultPath.trim();
  if (!trimmed) {
    throw new VaultOwnerLockError("VAULT_UNSAFE_PATH", "Vault path cannot be empty");
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    throw new VaultOwnerLockError("VAULT_UNSAFE_PATH", `Network UNC path is not supported for Vault-V1: ${trimmed}`);
  }
  const abs = resolve(trimmed);
  if (opts?.createIfMissing) {
    mkdirSync(abs, { recursive: true });
  } else if (!existsSync(abs)) {
    throw new VaultOwnerLockError("VAULT_UNSAFE_PATH", `Vault directory does not exist: ${abs}`);
  }
  return await realpath(abs);
}

/**
 * OS-kernel exclusive single-process mount lock backed by `.vault-owner.db` (non-WAL, locking_mode=EXCLUSIVE).
 * Rules:
 * - Strictly singleton per canonical vault root in-process (never pooled, never reopened).
 * - NEVER automatically unlinks or recreates a corrupt `.vault-owner.db` during runtime mount (prevents POSIX inode split-brain).
 * - Corruption fails closed with VAULT_OWNER_LOCK_CORRUPT and requires explicit offline CLI repair.
 */
export class VaultOwnerLock {
  private db: Database.Database | null = null;
  readonly lockDbPath: string;
  readonly mountSessionId: string;

  private constructor(
    readonly canonicalVaultRoot: string,
    db: Database.Database,
    mountSessionId: string,
  ) {
    this.lockDbPath = join(canonicalVaultRoot, ".vault-owner.db");
    this.db = db;
    this.mountSessionId = mountSessionId;
  }

  static async acquire(vaultPath: string): Promise<VaultOwnerLock> {
    const canonicalRoot = await validateAndCanonicalizeVaultRoot(vaultPath);
    if (activeLocksInProcess.has(canonicalRoot)) {
      throw new VaultOwnerLockError(
        "VAULT_ALREADY_MOUNTED",
        `Vault is already mounted in this process: ${canonicalRoot}`,
      );
    }

    const lockDbPath = join(canonicalRoot, ".vault-owner.db");
    const mountSessionId = randomUUID();
    let db: Database.Database | null = null;

    try {
      db = new Database(lockDbPath, { timeout: 0 });
      db.pragma("busy_timeout = 0");
      db.pragma("journal_mode = DELETE");
      db.pragma("locking_mode = EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE");
      db.exec(`
        CREATE TABLE IF NOT EXISTS owner_lock (
          slot INTEGER PRIMARY KEY CHECK(slot = 1),
          mount_session_id TEXT NOT NULL,
          pid INTEGER NOT NULL,
          hostname TEXT NOT NULL,
          acquired_at INTEGER NOT NULL
        );
      `);
      // Only the kernel lock is authoritative. Clear legacy diagnostics once, then
      // retain the exclusive lock without forcing an HDD journal sync per mount.
      db.exec("DELETE FROM owner_lock WHERE slot = 1");
      db.exec("COMMIT");

      const mode = String(db.pragma("locking_mode", { simple: true })).toLowerCase();
      if (mode !== "exclusive") {
        throw new VaultOwnerLockError(
          "VAULT_ALREADY_MOUNTED",
          `Expected EXCLUSIVE locking_mode on ${lockDbPath}, got ${mode}`,
        );
      }

      activeLocksInProcess.add(canonicalRoot);
      return new VaultOwnerLock(canonicalRoot, db, mountSessionId);
    } catch (error) {
      if (db) {
        try {
          if (db.inTransaction) db.exec("ROLLBACK");
        } catch {
          // ignore rollback failure on locked/corrupt db
        }
        try {
          db.close();
        } catch {
          // ignore close failure
        }
      }
      if (error instanceof VaultOwnerLockError) throw error;
      const code = error && typeof error === "object" ? String(Reflect.get(error, "code") ?? "") : "";
      const message = error instanceof Error ? error.message : String(error);
      if (code.includes("SQLITE_BUSY") || message.includes("database is locked")) {
        throw new VaultOwnerLockError(
          "VAULT_ALREADY_MOUNTED",
          `Vault is already mounted by another process: ${canonicalRoot}`,
        );
      }
      if (
        code.includes("SQLITE_CORRUPT") ||
        code.includes("SQLITE_NOTADB") ||
        message.includes("not a database") ||
        message.includes("malformed")
      ) {
        throw new VaultOwnerLockError(
          "VAULT_OWNER_LOCK_CORRUPT",
          `Owner lock database is corrupted (${lockDbPath}). Verify no active host process is running, then run offline CLI: vault repair-owner-lock --confirm-offline`,
        );
      }
      throw error;
    }
  }

  /**
   * Explicit offline repair utility (NEVER invoked automatically during runtime mount).
   * Moves the corrupt `.vault-owner.db` to staging/quarantine/ and creates a fresh valid lock file.
   */
  static async repairOffline(vaultPath: string, opts: { confirmOffline: boolean }): Promise<{ quarantinedPath: string | null }> {
    if (!opts.confirmOffline) {
      throw new Error("Offline repair requires explicit { confirmOffline: true }");
    }
    const canonicalRoot = await validateAndCanonicalizeVaultRoot(vaultPath);
    if (activeLocksInProcess.has(canonicalRoot)) {
      throw new VaultOwnerLockError("VAULT_ALREADY_MOUNTED", "Cannot repair owner lock while mounted in this process");
    }
    const lockDbPath = join(canonicalRoot, ".vault-owner.db");
    let quarantinedPath: string | null = null;
    if (existsSync(lockDbPath)) {
      const quarantineDir = join(canonicalRoot, "staging", "quarantine");
      mkdirSync(quarantineDir, { recursive: true });
      quarantinedPath = join(quarantineDir, `${Date.now()}_corrupt-owner.db`);
      await durableRename(lockDbPath, quarantinedPath);
    }
    // Verify freshly acquirable and release cleanly
    const probe = await VaultOwnerLock.acquire(canonicalRoot);
    probe.release();
    return { quarantinedPath };
  }

  get isHeld(): boolean {
    return this.db !== null;
  }

  release(): void {
    if (!this.db) return;
    try {
      this.db.close();
      this.db = null;
      activeLocksInProcess.delete(this.canonicalVaultRoot);
    } catch (error) {
      throw new VaultOwnerLockError(
        "VAULT_LOCK_RELEASE_FAILED",
        `Failed to release VaultOwnerLock for ${this.canonicalVaultRoot}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export function isSubPathInsideRoot(canonicalRoot: string, candidatePath: string): boolean {
  const abs = resolve(candidatePath);
  const rootWithSep = canonicalRoot.endsWith("\\") || canonicalRoot.endsWith("/")
    ? canonicalRoot
    : `${canonicalRoot}${process.platform === "win32" ? "\\" : "/"}`;
  if (process.platform === "win32") {
    return abs.toLowerCase() === canonicalRoot.toLowerCase() || abs.toLowerCase().startsWith(rootWithSep.toLowerCase());
  }
  return abs === canonicalRoot || abs.startsWith(rootWithSep);
}

export { dirname };
