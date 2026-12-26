// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SimilarityReview } from "../src/client/components/SimilarityReview";

it("previews and changes keepers without trashing protected files or submitting on cancel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const merged = vi.fn();
  const request = vi.fn(async (url: string) => Response.json(url.endsWith("/merge") ? { affected: 1 } :
    { tags: [url.split("/").at(-1)], folders: [], annotation: "" }));
  vi.stubGlobal("fetch", request);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const items = ["rated", "second", "third"].map((id, i) => ({
    id, name: id, width: 900, height: 1200, size: 1000, ext: "png", rating: i ? 0 : 4,
    score: 100 - i, modificationTime: 1,
  }));
  const click = async (selector: string) => {
    await act(async () => host.querySelector<HTMLElement>(selector)!.click());
  };
  try {
    await act(async () => root.render(createElement(SimilarityReview, { mediaAccess: null,
      onClose: vi.fn(), onMerged: merged, result: {
        mode: "manual", folderId: "creator:c", folders: [], scannedItems: 3, runId: "r", threshold: 90,
        finishedAt: "", groups: [{ id: "g", folderId: "creator:c", folderName: "作者",
          items, representativeId: "rated", threshold: 90 }],
      },
    })));
    vi.useFakeTimers();
    act(() => {
      host.querySelector(".sr-picture")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      vi.advanceTimersByTime(281);
    });
    expect(host.querySelector(".sr-preview img")?.getAttribute("alt")).toBe("rated.png");
    vi.useRealTimers();
    await click(".sr-unit:nth-child(2) button");
    await click("dd input:not(:disabled)");
    await click("footer .sr-primary");
    await click(".sr-confirm button");
    expect(request.mock.calls.every(([url]) => !url.endsWith("/merge"))).toBe(true);
    await click("footer .sr-primary");
    await click(".sr-confirm .sr-primary");
    expect(request).toHaveBeenCalledWith("/api/admin/similarity/merge", expect.objectContaining({
      body: JSON.stringify({ runId: "r", groups: [{ id: "g", keep: "second", copies: ["third"], excludedTags: ["third"] }] }),
    }));
    expect(merged).toHaveBeenCalledWith(1);
  } finally {
    vi.useRealTimers();
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
