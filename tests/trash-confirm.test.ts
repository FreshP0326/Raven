// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TrashConfirmDialog } from "../src/client/components/TrashConfirmDialog";

it("focuses Cancel, prevents duplicate submissions and leaves a failed operation retryable", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const request = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => request.promise);
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onCancel = vi.fn();
  const onStarted = vi.fn();
  const escape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  try {
    await act(async () => root.render(createElement(TrashConfirmDialog, {
      confirmDialog: { kind: "empty-trash" }, profileId: "test", trashCount: 17,
      restoreFocusRef: { current: null }, onCancel, onStarted,
    })));
    const [cancel, submit] = host.querySelectorAll("button");
    expect(document.activeElement).toBe(cancel);
    expect(fetch).not.toHaveBeenCalled();
    act(() => { submit.click(); submit.click(); escape(); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => request.resolve(Response.json({ error: "素材库离线" }, { status: 409 })));
    expect(host.querySelector("[role=alert]")?.textContent).toBe("素材库离线");
    expect(submit.disabled).toBe(false);
    expect(onStarted).not.toHaveBeenCalled();
    escape();
    expect(onCancel).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
