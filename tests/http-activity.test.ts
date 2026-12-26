import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpActivityTracker, isBackgroundHttpRequest } from "../src/server/http-activity.js";

describe("HTTP activity tracking", () => {
  afterEach(() => vi.restoreAllMocks());

  it("waits for the quiet period and all in-flight responses", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const tracker = new HttpActivityTracker();
    const response = new EventEmitter();

    tracker.track(response);
    now.mockReturnValue(20_000);
    expect(tracker.isIdle()).toBe(false);

    response.emit("finish");
    expect(tracker.isIdle()).toBe(false);
    now.mockReturnValue(30_000);
    expect(tracker.isIdle()).toBe(true);
    response.emit("close");
    expect(tracker.isIdle()).toBe(true);
  });

  it("does not treat status polling as foreground activity", () => {
    expect(isBackgroundHttpRequest("GET", "/api/health?v=1")).toBe(true);
    expect(isBackgroundHttpRequest("GET", "/api/admin/similarity/status")).toBe(true);
    expect(isBackgroundHttpRequest("POST", "/api/admin/similarity/status")).toBe(false);
    expect(isBackgroundHttpRequest("GET", "/api/items?folder=artist")).toBe(false);
  });
});
