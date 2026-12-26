import { describe, expect, it } from "vitest";
import { TrashJobManager, type TrashJobControl, type TrashJobKind } from "../src/server/trash-job-manager.js";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForStatus(
  manager: TrashJobManager,
  predicate: (snap: ReturnType<TrashJobManager["getSnapshot"]>) => boolean,
  timeoutMs = 2_000,
): Promise<ReturnType<TrashJobManager["getSnapshot"]>> {
  const startedAt = Date.now();
  while (true) {
    const snap = manager.getSnapshot();
    if (predicate(snap)) return snap;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for TrashJobManager state; last snapshot=${JSON.stringify(snap)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("TrashJobManager", () => {

  it("deduplicates empty-trash for the same profileId both while active and while queued, but allows different profileId", async () => {
    const manager = new TrashJobManager();
    const activeRelease = createDeferred();
    const activeStarted = createDeferred();
    let emptyARuns = 0;
    let emptyBRuns = 0;

    // Case 1: Active empty-trash for profile-a deduplicates a duplicate empty-trash for profile-a
    const first = manager.enqueue({
      kind: "empty-trash",
      profileId: "profile-a",
      run: async () => {
        emptyARuns += 1;
        activeStarted.resolve();
        await activeRelease.promise;
      },
    });
    expect(first.started).toBe(true);
    expect(first.deduplicated).toBe(false);
    await activeStarted.promise;

    const dupActive = manager.enqueue({
      kind: "empty-trash",
      profileId: "profile-a",
      run: async () => {
        emptyARuns += 1;
      },
    });
    expect(dupActive.started).toBe(false);
    expect(dupActive.queued).toBe(false);
    expect(dupActive.deduplicated).toBe(true);
    expect(dupActive.job.queuedCount).toBe(0);

    // Different profileId is queued rather than deduplicated
    const otherProfile = manager.enqueue({
      kind: "empty-trash",
      profileId: "profile-b",
      run: async () => {
        emptyBRuns += 1;
      },
    });
    expect(otherProfile.started).toBe(false);
    expect(otherProfile.queued).toBe(true);
    expect(otherProfile.deduplicated).toBe(false);
    expect(otherProfile.job.queuedCount).toBe(1);

    // Case 2: Queued empty-trash for profile-b deduplicates another empty-trash for profile-b
    const dupQueued = manager.enqueue({
      kind: "empty-trash",
      profileId: "profile-b",
      run: async () => {
        emptyBRuns += 1;
      },
    });
    expect(dupQueued.started).toBe(false);
    expect(dupQueued.queued).toBe(false);
    expect(dupQueued.deduplicated).toBe(true);
    expect(dupQueued.job.queuedCount).toBe(1);

    activeRelease.resolve();
    await waitForStatus(manager, (s) => s.status === "completed" && !manager.isActive());
    expect(emptyARuns).toBe(1);
    expect(emptyBRuns).toBe(1);
  });

  it("stopAndDrain() stops active and queued work and waits until the active runner fully settles", async () => {
    const manager = new TrashJobManager();
    const activeStarted = createDeferred();
    const activeUnwind = createDeferred();
    const events: string[] = [];
    const seenKinds: TrashJobKind[] = [];

    manager.enqueue({
      kind: "trash",
      profileId: "profile-a",
      run: async (control: TrashJobControl) => {
        seenKinds.push("trash");
        events.push("active:start");
        activeStarted.resolve();
        await activeUnwind.promise;
        expect(control.isStopped()).toBe(true);
        events.push("active:settled");
      },
    });
    manager.enqueue({
      kind: "restore",
      profileId: "profile-a",
      run: async () => {
        seenKinds.push("restore");
        events.push("queued:ran");
      },
    });

    await activeStarted.promise;

    let drained = false;
    const drainPromise = manager.stopAndDrain().then(() => {
      drained = true;
    });

    // Give microtasks a turn; stopAndDrain must NOT resolve before the active runner settles.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(drained).toBe(false);
    expect(manager.isActive()).toBe(true);

    activeUnwind.resolve();
    await drainPromise;

    expect(drained).toBe(true);
    expect(manager.isActive()).toBe(false);
    expect(events).toEqual(["active:start", "active:settled"]);
    expect(seenKinds).toEqual(["trash"]);
    const snap = manager.getSnapshot();
    expect(snap.status).toBe("stopped");
    expect(snap.queuedCount).toBe(0);
    expect(snap.queuedKinds).toEqual([]);
  });
});
