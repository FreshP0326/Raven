import { randomUUID } from "node:crypto";

export type TrashJobKind = "trash" | "restore" | "delete-selected" | "empty-trash";

/** Only an explicit full-bin confirmation can omit the selection. */
export function parseTrashDeletion(body: { confirmation?: unknown; itemIds?: unknown } | undefined) {
  const ids = body?.itemIds;
  if (ids === undefined && body?.confirmation === "EMPTY_TRASH") return { kind: "empty-trash" as const, ids: undefined };
  if (body?.confirmation !== "DELETE_SELECTED" || !Array.isArray(ids) || !ids.length || ids.length > 500 ||
      !ids.every((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id))) return null;
  return { kind: "delete-selected" as const, ids: [...new Set(ids)] };
}

export type TrashJobStatus = "idle" | "running" | "paused" | "completed" | "stopped" | "failed";

export type TrashJobPhase =
  | "idle"
  | "queued"
  | "scanning"
  | "moving"
  | "restoring"
  | "deleting-records"
  | "reclaiming-disk"
  | "done";

export interface TrashJobSnapshot {
  jobId: string | null;
  kind: TrashJobKind | null;
  profileId: string | null;
  status: TrashJobStatus;
  phase: TrashJobPhase;
  processed: number;
  total: number;
  succeeded: number;
  skipped: number;
  reclaimedBlobs: number;
  reclaimedBytes: number;
  gcTotal: number;
  gcProcessed: number;
  gcSkippedProtected: number;
  gcSkippedBusy: number;
  queuedCount: number;
  queuedKinds: TrashJobKind[];
  canPause: boolean;
  canResume: boolean;
  canStop: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
  message: string | null;
  error: string | null;
}

export type TrashJobProgressPatch = Partial<
  Pick<
    TrashJobSnapshot,
    | "phase"
    | "processed"
    | "total"
    | "succeeded"
    | "skipped"
    | "reclaimedBlobs"
    | "reclaimedBytes"
    | "gcTotal"
    | "gcProcessed"
    | "gcSkippedProtected"
    | "gcSkippedBusy"
    | "message"
  >
>;

export interface TrashJobControl {
  /** Resolves true when running/resumed, false when stopped; awaits without busy-looping when paused. */
  waitIfPaused(): Promise<boolean>;
  isStopped(): boolean;
  update(patch: TrashJobProgressPatch): void;
}

export interface TrashJobSpec {
  kind: TrashJobKind;
  profileId: string;
  total?: number;
  run: (control: TrashJobControl) => Promise<void>;
}

export const MAX_TRASH_JOB_ITEMS = 50_000;

export function parseTrashItemIds(raw: unknown, engine: "vault" | "eagle"): string[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const pattern = engine === "vault" ? /^[A-Za-z0-9_-]{1,128}$/ : /^[A-Za-z0-9_-]{1,64}$/;
  const ids = new Set<string>();
  for (const id of raw) {
    if (typeof id !== "string" || !pattern.test(id)) return null;
    ids.add(id);
    if (ids.size > MAX_TRASH_JOB_ITEMS) return null;
  }
  return [...ids];
}

export function trashBatchJob(
  profileId: string,
  ids: string[],
  operation: "trash" | "restore" | "hardDelete",
  sliceSize: number,
  apply: (chunk: string[]) => Promise<number>,
): TrashJobSpec {
  const restore = operation === "restore";
  const hard = operation === "hardDelete";
  const action = restore ? "正在还原素材" : hard ? "正在彻底删除" : "正在移入回收站";
  const total = ids.length;
  return {
    kind: restore ? "restore" : "trash",
    profileId,
    total,
    async run(control) {
      let processed = 0;
      let succeeded = 0;
      control.update({
        phase: restore ? "restoring" : hard ? "deleting-records" : "moving",
        total, processed, succeeded, skipped: 0, message: `${action} (0/${total})`,
      });
      while (processed < total) {
        if (control.isStopped() || !(await control.waitIfPaused())) return;
        const chunk = ids.slice(processed, processed + sliceSize);
        succeeded += await apply(chunk);
        processed += chunk.length;
        control.update({
          processed, succeeded, skipped: Math.max(0, processed - succeeded),
          message: `${action} (${processed}/${total})`,
        });
        if (processed < total && !control.isStopped()) await new Promise(resolve => setTimeout(resolve, 15));
      }
      if (!control.isStopped()) {
        control.update({
          message: restore ? `已还原 ${succeeded} 项素材` : hard ? `已彻底删除 ${succeeded} 项素材` : `已将 ${succeeded} 项素材移入回收站`,
        });
      }
    },
  };
}

export interface TrashJobEnqueueResult {
  started: boolean;
  queued: boolean;
  deduplicated: boolean;
  job: TrashJobSnapshot;
}

interface ActiveJobRuntime {
  jobId: string;
  kind: TrashJobKind;
  profileId: string;
  paused: boolean;
  stopped: boolean;
  pauseWaiters: Array<(keepGoing: boolean) => void>;
  promise: Promise<void>;
}

function createIdleSnapshot(now = Date.now()): TrashJobSnapshot {
  return {
    jobId: null,
    kind: null,
    profileId: null,
    status: "idle",
    phase: "idle",
    processed: 0,
    total: 0,
    succeeded: 0,
    skipped: 0,
    reclaimedBlobs: 0,
    reclaimedBytes: 0,
    gcTotal: 0,
    gcProcessed: 0,
    gcSkippedProtected: 0,
    gcSkippedBusy: 0,
    queuedCount: 0,
    queuedKinds: [],
    canPause: false,
    canResume: false,
    canStop: false,
    startedAt: null,
    finishedAt: null,
    updatedAt: now,
    message: null,
    error: null,
  };
}

function initialPhaseForKind(kind: TrashJobKind): TrashJobPhase {
  switch (kind) {
    case "trash":
      return "moving";
    case "restore":
      return "restoring";
    case "delete-selected":
    case "empty-trash":
      return "scanning";
  }
}

/**
 * Single authoritative domain state machine & serialized FIFO runner for background
 * recycle-bin operations (move to trash, restore from trash, empty trash + disk GC).
 */
export class TrashJobManager {
  private snapshot: TrashJobSnapshot = createIdleSnapshot();
  private active: ActiveJobRuntime | null = null;
  private readonly pending: TrashJobSpec[] = [];

  getSnapshot(): TrashJobSnapshot {
    return {
      ...this.snapshot,
      queuedKinds: [...this.snapshot.queuedKinds],
    };
  }

  isActive(): boolean {
    return this.active !== null;
  }

  enqueue(spec: TrashJobSpec): TrashJobEnqueueResult {
    // Deduplicate concurrent/queued empty-trash requests for the same profile.
    if (spec.kind === "empty-trash") {
      const activeSameEmpty =
        this.active !== null &&
        !this.active.stopped &&
        this.active.kind === "empty-trash" &&
        this.active.profileId === spec.profileId;
      const queuedSameEmpty = this.pending.some(
        (item) => item.kind === "empty-trash" && item.profileId === spec.profileId,
      );
      if (activeSameEmpty || queuedSameEmpty) {
        return {
          started: false,
          queued: false,
          deduplicated: true,
          job: this.getSnapshot(),
        };
      }
    }

    if (this.active === null) {
      this.startJob(spec);
      return {
        started: true,
        queued: false,
        deduplicated: false,
        job: this.getSnapshot(),
      };
    }

    this.pending.push(spec);
    this.syncQueueMetadata();
    return {
      started: false,
      queued: true,
      deduplicated: false,
      job: this.getSnapshot(),
    };
  }

  pause(): { ok: boolean; job: TrashJobSnapshot } {
    if (!this.active || this.active.stopped || this.active.paused || this.snapshot.status !== "running") {
      return { ok: false, job: this.getSnapshot() };
    }
    this.active.paused = true;
    this.snapshot.status = "paused";
    this.snapshot.canPause = false;
    this.snapshot.canResume = true;
    this.snapshot.canStop = true;
    this.snapshot.updatedAt = Date.now();
    return { ok: true, job: this.getSnapshot() };
  }

  resume(): { ok: boolean; job: TrashJobSnapshot } {
    if (!this.active || this.active.stopped || !this.active.paused || this.snapshot.status !== "paused") {
      return { ok: false, job: this.getSnapshot() };
    }
    this.active.paused = false;
    this.snapshot.status = "running";
    this.snapshot.canPause = true;
    this.snapshot.canResume = false;
    this.snapshot.canStop = true;
    this.snapshot.updatedAt = Date.now();
    this.releasePauseWaiters(this.active, true);
    return { ok: true, job: this.getSnapshot() };
  }

  stop(): { ok: boolean; job: TrashJobSnapshot } {
    const hadQueued = this.pending.length > 0;
    this.pending.length = 0;

    if (!this.active) return { ok: false, job: this.getSnapshot() };

    const wasAlreadyStopped = this.active.stopped;
    this.active.stopped = true;
    this.active.paused = false;
    this.snapshot.canPause = false;
    this.snapshot.canResume = false;
    this.snapshot.canStop = false;
    this.snapshot.queuedCount = 0;
    this.snapshot.queuedKinds = [];
    this.snapshot.message = "正在停止任务...";
    this.snapshot.updatedAt = Date.now();
    this.releasePauseWaiters(this.active, false);
    return { ok: !wasAlreadyStopped || hadQueued, job: this.getSnapshot() };
  }

  dismiss(): TrashJobSnapshot {
    if (this.active !== null) {
      return this.getSnapshot();
    }
    if (
      this.snapshot.status === "completed" ||
      this.snapshot.status === "stopped" ||
      this.snapshot.status === "failed"
    ) {
      this.snapshot = createIdleSnapshot();
    }
    return this.getSnapshot();
  }

  async stopAndDrain(): Promise<void> {
    this.stop();
    while (this.active !== null) {
      const current = this.active.promise;
      await current.catch(() => {});
    }
  }

  private syncQueueMetadata(): void {
    this.snapshot.queuedCount = this.pending.length;
    this.snapshot.queuedKinds = this.pending.map((item) => item.kind);
    this.snapshot.updatedAt = Date.now();
  }

  private releasePauseWaiters(runtime: ActiveJobRuntime, keepGoing: boolean): void {
    if (runtime.pauseWaiters.length === 0) return;
    const waiters = runtime.pauseWaiters.splice(0);
    for (const resolve of waiters) {
      resolve(keepGoing);
    }
  }

  private startJob(spec: TrashJobSpec): void {
    const now = Date.now();
    const jobId = randomUUID();

    this.snapshot = {
      jobId,
      kind: spec.kind,
      profileId: spec.profileId,
      status: "running",
      phase: initialPhaseForKind(spec.kind),
      processed: 0,
      total: Math.max(0, Math.trunc(spec.total ?? 0)),
      succeeded: 0,
      skipped: 0,
      reclaimedBlobs: 0,
      reclaimedBytes: 0,
      gcTotal: 0,
      gcProcessed: 0,
      gcSkippedProtected: 0,
      gcSkippedBusy: 0,
      queuedCount: this.pending.length,
      queuedKinds: this.pending.map((item) => item.kind),
      canPause: true,
      canResume: false,
      canStop: true,
      startedAt: now,
      finishedAt: null,
      updatedAt: now,
      message: null,
      error: null,
    };

    const runtime: ActiveJobRuntime = {
      jobId,
      kind: spec.kind,
      profileId: spec.profileId,
      paused: false,
      stopped: false,
      pauseWaiters: [],
      promise: Promise.resolve(),
    };
    this.active = runtime;

    const control: TrashJobControl = {
      waitIfPaused: async (): Promise<boolean> => {
        if (runtime.stopped) return false;
        if (!runtime.paused) return true;
        return new Promise<boolean>((resolve) => {
          runtime.pauseWaiters.push(resolve);
        });
      },
      isStopped: (): boolean => runtime.stopped,
      update: (patch: TrashJobProgressPatch): void => {
        if (this.active !== runtime) return;
        if (patch.phase !== undefined) this.snapshot.phase = patch.phase;
        if (patch.processed !== undefined) this.snapshot.processed = Math.max(0, Math.trunc(patch.processed));
        if (patch.total !== undefined) this.snapshot.total = Math.max(0, Math.trunc(patch.total));
        if (patch.succeeded !== undefined) this.snapshot.succeeded = Math.max(0, Math.trunc(patch.succeeded));
        if (patch.skipped !== undefined) this.snapshot.skipped = Math.max(0, Math.trunc(patch.skipped));
        if (patch.reclaimedBlobs !== undefined) {
          this.snapshot.reclaimedBlobs = Math.max(0, Math.trunc(patch.reclaimedBlobs));
        }
        if (patch.reclaimedBytes !== undefined) {
          this.snapshot.reclaimedBytes = Math.max(0, Math.trunc(patch.reclaimedBytes));
        }
        if (patch.gcTotal !== undefined) this.snapshot.gcTotal = Math.max(0, Math.trunc(patch.gcTotal));
        if (patch.gcProcessed !== undefined) this.snapshot.gcProcessed = Math.max(0, Math.trunc(patch.gcProcessed));
        if (patch.gcSkippedProtected !== undefined) {
          this.snapshot.gcSkippedProtected = Math.max(0, Math.trunc(patch.gcSkippedProtected));
        }
        if (patch.gcSkippedBusy !== undefined) {
          this.snapshot.gcSkippedBusy = Math.max(0, Math.trunc(patch.gcSkippedBusy));
        }
        if (patch.message !== undefined) this.snapshot.message = patch.message;
        this.snapshot.updatedAt = Date.now();
      },
    };

    runtime.promise = (async () => {
      try {
        await spec.run(control);
        const finishedAt = Date.now();
        if (this.active === runtime) {
          this.snapshot.status = runtime.stopped ? "stopped" : "completed";
          this.snapshot.phase = "done";
          this.snapshot.canPause = false;
          this.snapshot.canResume = false;
          this.snapshot.canStop = false;
          this.snapshot.finishedAt = finishedAt;
          this.snapshot.updatedAt = finishedAt;
          if (runtime.stopped) {
            this.snapshot.message = this.snapshot.message === "正在停止任务..." ? "任务已停止" : this.snapshot.message;
          }
        }
      } catch (error) {
        const finishedAt = Date.now();
        if (this.active === runtime) {
          if (runtime.stopped) {
            this.snapshot.status = "stopped";
            this.snapshot.message = "任务已停止";
          } else {
            this.snapshot.status = "failed";
            this.snapshot.error = error instanceof Error ? error.message : String(error);
          }
          this.snapshot.phase = "done";
          this.snapshot.canPause = false;
          this.snapshot.canResume = false;
          this.snapshot.canStop = false;
          this.snapshot.finishedAt = finishedAt;
          this.snapshot.updatedAt = finishedAt;
        }
      } finally {
        this.releasePauseWaiters(runtime, false);
        if (this.active === runtime) {
          this.active = null;
          if (this.pending.length > 0) {
            const next = this.pending.shift()!;
            this.startJob(next);
          } else {
            this.snapshot.queuedCount = this.pending.length;
            this.snapshot.queuedKinds = this.pending.map((item) => item.kind);
          }
        }
      }
    })();
  }
}
