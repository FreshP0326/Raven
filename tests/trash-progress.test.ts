// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TrashProgress } from "../src/client/components/TrashProgress";
import { TrashJobManager, type TrashJobStatus } from "../src/server/trash-job-manager";

it("dismisses a completed trash job after seven seconds without closing a replacement job", () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const dismiss = vi.fn();
  const snapshot = new TrashJobManager().getSnapshot();
  const render = (jobId: string, status: TrashJobStatus) => act(() => {
    root.render(createElement(TrashProgress, {
      job: { ...snapshot, jobId, status, kind: "trash" },
      controlBusy: false, onPause: vi.fn(), onResume: vi.fn(), onStop: vi.fn(), onDismiss: () => dismiss(jobId),
    }));
  });
  try {
    render("one", "completed");
    vi.advanceTimersByTime(6000);
    render("two", "running");
    vi.advanceTimersByTime(8000);
    render("two", "completed");
    vi.advanceTimersByTime(6000);
    render("two", "completed");
    vi.advanceTimersByTime(999);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledExactlyOnceWith("two");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
