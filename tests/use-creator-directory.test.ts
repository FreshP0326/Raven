// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCreatorDirectory } from "../src/client/useCreatorDirectory";
import type { CreatorDirectory } from "../src/server/vault/index";

function makeDirectory(overrides: Partial<CreatorDirectory> = {}): CreatorDirectory {
  return {
    countsReady: true,
    partial: false,
    enabled: true,
    unread: 0,
    groups: [],
    creators: [
      {
        due: null,
        strategy: null,
        review: false,
        id: "c1",
        name: "Alice",
        topic: false,
        accounts: [],
        extras: {},
        rules: {},
        hours: null,
        syncError: null,
        provider: null,
        sourceTag: null,
        count: 5,
        favorite: false,
        subscribed: false,
        aliases: [],
        folderIds: [],
        updated: 100,
        groups: [],
        avatar: null,
      },
    ],
    ...overrides,
  };
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type RecordedFetch = {
  url: string;
  signal: AbortSignal;
  aborted: boolean;
  deferred: Deferred<Response>;
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("useCreatorDirectory", () => {
  let container: HTMLDivElement;
  let root: Root;
  let calls: RecordedFetch[];
  let latest: ReturnType<typeof useCreatorDirectory>;

  function Harness(props: { profileId: string | null; enabled: boolean; revision?: string }) {
    latest = useCreatorDirectory(props.profileId, props.enabled, props.revision);
    return null;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const signal = init?.signal as AbortSignal;
        const d = deferred<Response>();
        const entry: RecordedFetch = { url, signal, aborted: false, deferred: d };
        signal?.addEventListener("abort", () => {
          entry.aborted = true;
          d.reject(new DOMException("Aborted", "AbortError"));
        });
        calls.push(entry);
        return d.promise;
      }),
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("loads sidebar summary first, renders immediately, and hydrates full directory in background", async () => {
    await act(async () => {
      root.render(createElement(Harness, { profileId: "p1", enabled: true, revision: "1" }));
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/api/admin/creators?profileId=p1&view=sidebar");

    await act(async () => {
      calls[0].deferred.resolve(jsonResponse(makeDirectory({ partial: true, countsReady: true })));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest.directory?.partial).toBe(true);
    expect(latest.directory?.creators).toHaveLength(1);
    expect(calls).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(60);
    });

    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe("/api/admin/creators?profileId=p1");

    await act(async () => {
      calls[1].deferred.resolve(
        jsonResponse(
          makeDirectory({
            partial: false,
            countsReady: true,
            creators: [{ ...makeDirectory().creators[0], provider: "pixiv", sourceTag: "42" }],
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest.directory?.partial).toBe(false);
    expect(latest.directory?.creators[0].provider).toBe("pixiv");
  });

  it("does not abort an in-flight sidebar load on rapid revision ticks and coalesces follow-up refresh", async () => {
    await act(async () => {
      root.render(createElement(Harness, { profileId: "p1", enabled: true, revision: "10" }));
    });
    expect(calls).toHaveLength(1);

    await act(async () => {
      root.render(createElement(Harness, { profileId: "p1", enabled: true, revision: "11" }));
      root.render(createElement(Harness, { profileId: "p1", enabled: true, revision: "12" }));
      root.render(createElement(Harness, { profileId: "p1", enabled: true, revision: "13" }));
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].aborted).toBe(false);

    await act(async () => {
      calls[0].deferred.resolve(jsonResponse(makeDirectory({ partial: true, countsReady: true })));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest.directory?.creators).toHaveLength(1);
    expect(calls).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(60);
    });

    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe("/api/admin/creators?profileId=p1");

    await act(async () => {
      calls[1].deferred.resolve(jsonResponse(makeDirectory({ partial: false, countsReady: true })));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Rapid revision ticks within the throttle window are deferred until 3s elapses.
    await act(async () => {
      root.render(createElement(Harness, { profileId: "p1", enabled: true, revision: "14" }));
      root.render(createElement(Harness, { profileId: "p1", enabled: true, revision: "15" }));
    });
    expect(calls).toHaveLength(2);

    await act(async () => {
      vi.advanceTimersByTime(3100);
    });
    expect(calls).toHaveLength(3);
  });

  it("shows a stalled prefetch after switching tabs and recovers on retry", async () => {
    await act(async () => {
      root.render(createElement(Harness, { profileId: "p1", enabled: false }));
    });
    await act(async () => latest.prefetch());
    await act(async () => {
      root.render(createElement(Harness, { profileId: "p1", enabled: true }));
    });
    await act(async () => { vi.advanceTimersByTime(35_000); });
    expect(calls[0].aborted).toBe(true);
    expect(latest.error).toBe("创作者加载超时");
    await act(async () => latest.refresh());
    await act(async () => calls[1].deferred.resolve(jsonResponse(makeDirectory())));
    expect(latest.directory?.creators).toHaveLength(1);
    expect(latest.error).toBe("");
  });

  it("shares hover prefetch request with enabled transition without duplicate fetch", async () => {
    await act(async () => {
      root.render(createElement(Harness, { profileId: "p1", enabled: false, revision: "1" }));
    });
    expect(calls).toHaveLength(0);

    await act(async () => {
      latest.prefetch();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/api/admin/creators?profileId=p1&view=sidebar");

    // Clicking "创作者" while prefetch is in flight must reuse the same request.
    await act(async () => {
      root.render(createElement(Harness, { profileId: "p1", enabled: true, revision: "1" }));
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].aborted).toBe(false);

    await act(async () => {
      calls[0].deferred.resolve(jsonResponse(makeDirectory({ partial: true, countsReady: true })));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest.directory?.partial).toBe(true);
    expect(latest.directory?.creators).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe("/api/admin/creators?profileId=p1");
  });
});
