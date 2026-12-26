export interface LeaseHandle {
  readonly operationId: string;
  readonly kind: "read" | "publish" | "delete" | "delete-barrier";
  readonly hashes: readonly string[];
  release(): void;
}

export interface OperationHandle {
  readonly operationId: string;
  readonly kind: string;
  end(): void;
}

interface HashState {
  readers: number;
  activePublishOp: string | null;
  publishWaiters: Array<() => void>;
  deletingOp: string | null;
  deleteDoneWaiters: Array<() => void>;
}

const HEX64_RE = /^[0-9a-f]{64}$/;

/**
 * Main-process centralized symmetric ObjectLeaseManager:
 * - Global lexicographical 64-hex ordering for multi-hash acquisitions (zero ABBA deadlocks).
 * - Strict LIFO release assertion (in strict/test mode) & duplicate-release guard.
 * - Forbidden implicit upgrade (operation holding Read/Publish cannot acquire Delete or DeleteBarrier).
 * - barrierPending flag prevents DeleteBarrier starvation under continuous GC delete attempts.
 * - Operation-level activeOperations counter ensures Safe Eject waits for whole multi-step operations (backup/snapshot/restore).
 */
export class ObjectLeaseManager {
  private readonly states = new Map<string, HashState>();
  private readonly opLeases = new Map<string, Array<{ kind: LeaseHandle["kind"]; hashes: string[] }>>();
  private readonly activeDeletes = new Set<string>();
  private readonly barrierWaiters: Array<() => void> = [];
  private readonly drainWaiters: Array<() => void> = [];
  private readonly activeOps = new Map<string, string>();
  private deleteBarrierCount = 0;
  private barrierPendingCount = 0;

  constructor(private readonly strictOrderCheck = process.env.NODE_ENV !== "production") {}

  private getOrCreate(hash: string): HashState {
    if (!HEX64_RE.test(hash)) {
      throw new Error(`Invalid content_hash for lease: ${hash}`);
    }
    let st = this.states.get(hash);
    if (!st) {
      st = {
        readers: 0,
        activePublishOp: null,
        publishWaiters: [],
        deletingOp: null,
        deleteDoneWaiters: [],
      };
      this.states.set(hash, st);
    }
    return st;
  }

  private cleanupState(hash: string, st: HashState): void {
    if (
      st.readers === 0 &&
      st.activePublishOp === null &&
      st.publishWaiters.length === 0 &&
      st.deletingOp === null &&
      st.deleteDoneWaiters.length === 0
    ) {
      this.states.delete(hash);
    }
  }

  private normalizeHashes(hashes: string | string[]): string[] {
    const raw = Array.isArray(hashes) ? hashes : [hashes];
    if (raw.length === 0) throw new Error("At least one hash is required for lease acquisition");
    const unique = [...new Set(raw)].sort();
    for (const h of unique) {
      if (!HEX64_RE.test(h)) throw new Error(`Invalid content_hash: ${h}`);
    }
    return unique;
  }

  private assertNoExistingLeasesForOp(opId: string, forbiddenKinds: Array<LeaseHandle["kind"]>, action: string): void {
    const held = this.opLeases.get(opId);
    if (!held) return;
    for (const entry of held) {
      if (forbiddenKinds.includes(entry.kind)) {
        throw new Error(`Programmer error: operation ${opId} holding ${entry.kind} lease cannot ${action}`);
      }
    }
  }

  private pushOpLease(opId: string, kind: LeaseHandle["kind"], hashes: string[]): void {
    let stack = this.opLeases.get(opId);
    if (!stack) {
      stack = [];
      this.opLeases.set(opId, stack);
    }
    stack.push({ kind, hashes });
  }

  private popOpLease(opId: string, kind: LeaseHandle["kind"], hashes: string[]): void {
    const stack = this.opLeases.get(opId);
    if (!stack || stack.length === 0) {
      throw new Error(`Programmer error: duplicate or unmatched release for operation ${opId}`);
    }
    const top = stack[stack.length - 1];
    const matchesTop = top.kind === kind && top.hashes.length === hashes.length && top.hashes.every((h, i) => h === hashes[i]);
    if (matchesTop) {
      stack.pop();
    } else if (this.strictOrderCheck) {
      throw new Error(
        `Programmer error: non-LIFO lease release for operation ${opId} (expected ${top.kind}, got ${kind})`,
      );
    } else {
      const idx = stack.findIndex(
        (e) => e.kind === kind && e.hashes.length === hashes.length && e.hashes.every((h, i) => h === hashes[i]),
      );
      if (idx < 0) throw new Error(`Programmer error: unmatched release for operation ${opId}`);
      stack.splice(idx, 1);
    }
    if (stack.length === 0) this.opLeases.delete(opId);
  }

  private notifyIfDrained(): void {
    if (
      this.activeOps.size === 0 &&
      this.activeDeletes.size === 0 &&
      this.deleteBarrierCount === 0 &&
      this.barrierPendingCount === 0 &&
      this.opLeases.size === 0
    ) {
      const waiters = this.drainWaiters.splice(0);
      for (const w of waiters) w();
    }
  }

  beginOperation(operationId: string, kind: string): OperationHandle {
    if (this.activeOps.has(operationId)) {
      throw new Error(`Duplicate active operationId: ${operationId}`);
    }
    this.activeOps.set(operationId, kind);
    let ended = false;
    return {
      operationId,
      kind,
      end: () => {
        if (ended) throw new Error(`Duplicate operation end(): ${operationId}`);
        ended = true;
        this.activeOps.delete(operationId);
        this.notifyIfDrained();
      },
    };
  }

  async acquireRead(operationId: string, hashesInput: string | string[]): Promise<LeaseHandle> {
    const hashes = this.normalizeHashes(hashesInput);
    const acquired: string[] = [];
    try {
      for (const h of hashes) {
        const st = this.getOrCreate(h);
        while (st.deletingOp !== null) {
          await new Promise<void>((resolve) => st.deleteDoneWaiters.push(resolve));
        }
        st.readers += 1;
        acquired.push(h);
      }
    } catch (error) {
      for (let i = acquired.length - 1; i >= 0; i--) {
        const st = this.states.get(acquired[i]);
        if (st) {
          st.readers -= 1;
          this.cleanupState(acquired[i], st);
        }
      }
      throw error;
    }

    this.pushOpLease(operationId, "read", hashes);
    let released = false;
    return {
      operationId,
      kind: "read",
      hashes,
      release: () => {
        if (released) throw new Error(`Duplicate release on read lease (${operationId})`);
        this.popOpLease(operationId, "read", hashes);
        released = true;
        for (let i = hashes.length - 1; i >= 0; i--) {
          const h = hashes[i];
          const st = this.states.get(h);
          if (st) {
            st.readers -= 1;
            this.cleanupState(h, st);
          }
        }
        this.notifyIfDrained();
      },
    };
  }

  async acquirePublish(operationId: string, hashesInput: string | string[]): Promise<LeaseHandle> {
    const hashes = this.normalizeHashes(hashesInput);
    const acquired: string[] = [];
    try {
      for (const h of hashes) {
        const st = this.getOrCreate(h);
        while (st.deletingOp !== null || st.activePublishOp !== null) {
          if (st.deletingOp !== null) {
            await new Promise<void>((resolve) => st.deleteDoneWaiters.push(resolve));
          } else {
            await new Promise<void>((resolve) => st.publishWaiters.push(resolve));
          }
        }
        st.activePublishOp = operationId;
        acquired.push(h);
      }
    } catch (error) {
      for (let i = acquired.length - 1; i >= 0; i--) {
        const st = this.states.get(acquired[i]);
        if (st) {
          st.activePublishOp = null;
          const next = st.publishWaiters.shift();
          if (next) next();
          this.cleanupState(acquired[i], st);
        }
      }
      throw error;
    }

    this.pushOpLease(operationId, "publish", hashes);
    let released = false;
    return {
      operationId,
      kind: "publish",
      hashes,
      release: () => {
        if (released) throw new Error(`Duplicate release on publish lease (${operationId})`);
        this.popOpLease(operationId, "publish", hashes);
        released = true;
        for (let i = hashes.length - 1; i >= 0; i--) {
          const h = hashes[i];
          const st = this.states.get(h);
          if (st) {
            st.activePublishOp = null;
            const next = st.publishWaiters.shift();
            if (next) next();
            this.cleanupState(h, st);
          }
        }
        this.notifyIfDrained();
      },
    };
  }

  /**
   * Non-blocking DeleteLease acquisition.
   * Immediately returns null if any Read/Publish/Delete holds the hash OR any DeleteBarrier is active or pending.
   */
  tryAcquireDelete(operationId: string, hashesInput: string | string[]): LeaseHandle | null {
    this.assertNoExistingLeasesForOp(operationId, ["read", "publish"], "upgrade to DeleteLease");
    if (this.deleteBarrierCount > 0 || this.barrierPendingCount > 0) {
      return null;
    }
    const hashes = this.normalizeHashes(hashesInput);
    for (const h of hashes) {
      const st = this.states.get(h);
      if (st && (st.readers > 0 || st.activePublishOp !== null || st.deletingOp !== null)) {
        return null;
      }
    }
    for (const h of hashes) {
      const st = this.getOrCreate(h);
      st.deletingOp = operationId;
      this.activeDeletes.add(h);
    }

    this.pushOpLease(operationId, "delete", hashes);
    let released = false;
    return {
      operationId,
      kind: "delete",
      hashes,
      release: () => {
        if (released) throw new Error(`Duplicate release on delete lease (${operationId})`);
        this.popOpLease(operationId, "delete", hashes);
        released = true;
        for (let i = hashes.length - 1; i >= 0; i--) {
          const h = hashes[i];
          this.activeDeletes.delete(h);
          const st = this.states.get(h);
          if (st) {
            st.deletingOp = null;
            const doneWaiters = st.deleteDoneWaiters.splice(0);
            for (const w of doneWaiters) w();
            this.cleanupState(h, st);
          }
        }
        if (this.activeDeletes.size === 0 && this.barrierWaiters.length > 0) {
          const bWaiters = this.barrierWaiters.splice(0);
          for (const w of bWaiters) w();
        }
        this.notifyIfDrained();
      },
    };
  }

  /**
   * DeleteBarrier: sets barrierPendingCount first (blocking new tryAcquireDelete immediately to prevent starvation),
   * waits for all existing activeDeletes to drain to 0, then increments deleteBarrierCount.
   */
  async acquireDeleteBarrier(operationId: string): Promise<LeaseHandle> {
    this.assertNoExistingLeasesForOp(operationId, ["read", "publish", "delete"], "acquire DeleteBarrier");
    this.barrierPendingCount += 1;
    try {
      while (this.activeDeletes.size > 0) {
        await new Promise<void>((resolve) => this.barrierWaiters.push(resolve));
      }
      this.deleteBarrierCount += 1;
    } finally {
      this.barrierPendingCount -= 1;
    }

    this.pushOpLease(operationId, "delete-barrier", []);
    let released = false;
    return {
      operationId,
      kind: "delete-barrier",
      hashes: [],
      release: () => {
        if (released) throw new Error(`Duplicate release on delete-barrier (${operationId})`);
        this.popOpLease(operationId, "delete-barrier", []);
        released = true;
        this.deleteBarrierCount -= 1;
        this.notifyIfDrained();
      },
    };
  }

  async waitForAllDrained(timeoutMs = 15_000): Promise<void> {
    if (
      this.activeOps.size === 0 &&
      this.activeDeletes.size === 0 &&
      this.deleteBarrierCount === 0 &&
      this.barrierPendingCount === 0 &&
      this.opLeases.size === 0
    ) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.drainWaiters.indexOf(onDrain);
        if (idx >= 0) this.drainWaiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for leases/operations to drain (ops=${this.activeOps.size}, leases=${this.opLeases.size}, deletes=${this.activeDeletes.size}, barriers=${this.deleteBarrierCount})`,
          ),
        );
      }, timeoutMs);
      const onDrain = () => {
        clearTimeout(timer);
        resolve();
      };
      this.drainWaiters.push(onDrain);
    });
  }

  getStats(): {
    activeOperations: number;
    activeLeaseGroups: number;
    activeDeletes: number;
    deleteBarrierCount: number;
    barrierPendingCount: number;
  } {
    return {
      activeOperations: this.activeOps.size,
      activeLeaseGroups: this.opLeases.size,
      activeDeletes: this.activeDeletes.size,
      deleteBarrierCount: this.deleteBarrierCount,
      barrierPendingCount: this.barrierPendingCount,
    };
  }
}
