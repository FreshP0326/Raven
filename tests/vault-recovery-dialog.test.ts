// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { VaultSnapshots } from "../src/client/components/VaultRecovery";

it("requires a separate decision before restoring or deleting a specific snapshot", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async () => Response.json({ message: "完成" }));
  vi.stubGlobal("fetch", fetch);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(VaultSnapshots, {
      snapshots: [{ id: "s1", kind: "manual", state: "PUBLISHED", objectCount: 23, createdAt: 1800000000000 }],
      name: "插画", disabled: false, onChanged: vi.fn(),
    })));
    const [restore, remove] = host.querySelectorAll("button");
    act(() => remove.click());
    expect(document.activeElement?.textContent).toBe("取消");
    act(() => host.querySelector<HTMLButtonElement>("dialog button")!.click());
    act(() => restore.click());
    expect(host.querySelector("dialog")?.textContent).toContain("插画");
    expect(host.querySelector("dialog")?.textContent).toContain("23 个对象");
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>("dialog .danger")!.click());
    expect(fetch).toHaveBeenCalledWith("/api/admin/vault/restore", expect.objectContaining({
      body: JSON.stringify({ snapshotId: "s1", confirmation: "RESTORE", deepVerifyHashes: true }),
    }));
    expect(host.querySelector("dialog")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
