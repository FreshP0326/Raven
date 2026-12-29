import { makeTempDir } from "../temp-directory.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalJsonStringify,
  computeEnvelopeSha256,
  signEnvelope,
  verifyEnvelopeSha256,
} from "../../src/server/vault/internal/canonical-json.js";
import { ObjectLeaseManager } from "../../src/server/vault/internal/lease-manager.js";
import { VaultOwnerLock, VaultOwnerLockError } from "../../src/server/vault/internal/owner-lock.js";
import {
  durableRename,
  durableUnlink,
  durableWriteFile,
  getPlatformDurabilityCapabilities,
} from "../../src/server/vault/internal/portability-fs.js";

describe("S1 Foundation: Canonical JSON, PortabilityFs, VaultOwnerLock & ObjectLeaseManager", () => {
  it("produces deterministic Canonical JSON and verifies golden-vector envelope checksum", () => {
    const docA = { b: 2, a: "hello", nested: { z: true, y: [3, 1, 2] }, undef: undefined };
    const docB = { nested: { y: [3, 1, 2], z: true }, a: "hello", b: 2 };
    const canonA = canonicalJsonStringify(docA);
    const canonB = canonicalJsonStringify(docB);
    expect(canonA).toBe('{"a":"hello","b":2,"nested":{"y":[3,1,2],"z":true}}');
    expect(canonA).toBe(canonB);

    const expectedSha = createHash("sha256").update(Buffer.from(canonA, "utf8")).digest("hex");
    expect(computeEnvelopeSha256(docA)).toBe(expectedSha);

    const signed = signEnvelope<{ a: string; b: number; sha256: string }>({ a: "hello", b: 2 });
    expect(verifyEnvelopeSha256(signed)).toBe(true);
    expect(verifyEnvelopeSha256({ ...signed, b: 3 })).toBe(false);
  });

  it("supports durableWriteFile, durableRename, durableUnlink and honest platform durability capability", async () => {
    const dir = makeTempDir("vault-pfs-");
    const caps = getPlatformDurabilityCapabilities();
    expect(caps.dirSyncSupported).toBe(process.platform !== "win32");

    const f1 = join(dir, "a.json");
    const f2 = join(dir, "b.json");
    await durableWriteFile(f1, '{"k":1}');
    expect(existsSync(f1)).toBe(true);

    await durableRename(f1, f2, { setReadOnlyPosix: true });
    expect(existsSync(f1)).toBe(false);
    expect(existsSync(f2)).toBe(true);

    // Overwrite read-only target cleanly
    await durableWriteFile(f2, '{"k":2}');
    expect(await durableUnlink(f2)).toBe(true);
    expect(await durableUnlink(f2, { ignoreMissing: true })).toBe(false);
  });

  it("enforces OS-kernel dual-process EXCLUSIVE lock on .vault-owner.db and fails closed on corruption", async () => {
    const vaultDir = makeTempDir("vault-owner-");
    // Reopen the initialized file so this exercises a mount without a schema write.
    (await VaultOwnerLock.acquire(vaultDir)).release();
    const lock = await VaultOwnerLock.acquire(vaultDir);
    try {
      // Second independent OS process attempting BEGIN EXCLUSIVE must get SQLITE_BUSY!
      const probeScript = `
        const Database = require('better-sqlite3');
        const db = new Database(${JSON.stringify(lock.lockDbPath)}, { timeout: 0 });
        db.pragma('busy_timeout = 0');
        db.pragma('locking_mode = EXCLUSIVE');
        try {
          db.exec('BEGIN EXCLUSIVE');
          console.log('ACQUIRED_UNEXPECTED');
        } catch (err) {
          console.log('BLOCKED:' + (err.code || err.message));
        } finally {
          db.close();
        }
      `;
      const res = spawnSync(process.execPath, ["-e", probeScript], { encoding: "utf8" });
      expect(res.stdout).toContain("BLOCKED:");
      expect(res.stdout).not.toContain("ACQUIRED_UNEXPECTED");
    } finally {
      lock.release();
    }

    // Corrupt `.vault-owner.db` must FAIL-CLOSED (never auto-unlinked on mount!)
    writeFileSync(lock.lockDbPath, "NOT_A_VALID_SQLITE_FILE_CORRUPTED_BYTES");
    await expect(VaultOwnerLock.acquire(vaultDir)).rejects.toMatchObject({
      code: "VAULT_OWNER_LOCK_CORRUPT",
    } satisfies Partial<VaultOwnerLockError>);

    // Explicit offline CLI repair quarantines corrupt file and restores lock
    const repair = await VaultOwnerLock.repairOffline(vaultDir, { confirmOffline: true });
    expect(repair.quarantinedPath).toBeTruthy();
    expect(existsSync(repair.quarantinedPath!)).toBe(true);

    const reacquired = await VaultOwnerLock.acquire(vaultDir);
    reacquired.release();
  });

  it("keeps awakened leases visible to deletion", async () => {
    const leases = new ObjectLeaseManager(true);
    const hash = "a".repeat(64);
    for (const kind of ["read", "publish"] as const) {
      const deletion = leases.tryAcquireDelete("gc", hash)!;
      const pending = kind === "read" ? leases.acquireRead(kind, hash) : leases.acquirePublish(kind, hash);
      deletion.release();
      const active = await pending;
      expect(leases.tryAcquireDelete("other", hash)).toBeNull();
      active.release();
    }
  });

  it("enforces ObjectLeaseManager global lexicographical lock order, LIFO release, no upgrade, barrierPending anti-starvation & activeOperations", async () => {
    const leases = new ObjectLeaseManager(true);
    const hA = "a".repeat(64);
    const hB = "b".repeat(64);

    // Multi-hash concurrent acquisition in opposite input order -> sorted lexicographically -> zero ABBA deadlock!
    const [l1, l2] = await Promise.all([
      leases.acquireRead("op1", [hB, hA]),
      leases.acquireRead("op2", [hA, hB]),
    ]);
    expect(l1.hashes).toEqual([hA, hB]);
    expect(l2.hashes).toEqual([hA, hB]);

    // Forbidden upgrade from Read -> Delete or DeleteBarrier
    expect(() => leases.tryAcquireDelete("op1", hA)).toThrow(/Programmer error/);
    await expect(leases.acquireDeleteBarrier("op1")).rejects.toThrow(/Programmer error/);

    // Non-LIFO release throws in strict mode
    const l1b = await leases.acquireRead("op1", hB);
    expect(() => l1.release()).toThrow(/non-LIFO/);
    l1b.release();
    l1.release();
    l2.release();

    // barrierPending anti-starvation: while DeleteBarrier waits for active Delete(hA), new tryAcquireDelete(hB) returns null immediately!
    const delA = leases.tryAcquireDelete("gc1", hA);
    expect(delA).not.toBeNull();
    let barrierAcquired = false;
    const barrierPromise = leases.acquireDeleteBarrier("snap1").then((b) => {
      barrierAcquired = true;
      return b;
    });

    // While barrier is waiting, new delete on unrelated hash hB is blocked immediately
    expect(leases.tryAcquireDelete("gc2", hB)).toBeNull();
    expect(barrierAcquired).toBe(false);

    delA!.release();
    const barrier = await barrierPromise;
    expect(barrierAcquired).toBe(true);
    expect(leases.tryAcquireDelete("gc2", hB)).toBeNull();
    barrier.release();

    // activeOperations blocks waitForAllDrained until operation ends
    const op = leases.beginOperation("backup-op", "external-backup");
    let drained = false;
    const drainPromise = leases.waitForAllDrained(2_000).then(() => {
      drained = true;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(drained).toBe(false);
    op.end();
    await drainPromise;
    expect(drained).toBe(true);
  });
});
