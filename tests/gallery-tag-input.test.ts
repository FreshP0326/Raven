// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { GalleryTagInput } from "../src/client/components/GalleryTagInput";

it("keeps Chinese suggestions offline, replaces just the current token and consumes Escape", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const outerKey = vi.fn();
  const requests = vi.fn(async (url: string) => {
    if (url === "/api/tags") return Response.json({ tags: [] });
    if (url.includes("source=dictionary")) return Response.json([
      { tag: "faceless", translation: "无脸", count: 100 },
      { tag: "faceless_male", translation: "无脸男性", count: 50 },
    ]);
    return new Response(null, { status: 502 });
  });
  vi.stubGlobal("fetch", requests);
  function Search() {
    const [query, onChange] = useState("sky -无脸 blue");
    return createElement("div", { onKeyDown: outerKey },
      createElement(GalleryTagInput, { source: "gelbooru", label: "Gelbooru", query, onChange }));
  }
  try {
    await act(async () => root.render(createElement(Search)));
    const input = host.querySelector("input")!;
    const press = (key: string) => act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    act(() => { input.setSelectionRange(7, 7); input.focus(); });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(host.textContent).toContain("Gelbooru 查询失败");
    expect(host.textContent).toContain("无脸男性");
    expect(requests.mock.calls.map(([url]) => url)).toEqual([
      "/api/tags", expect.stringContaining("source=dictionary"), expect.stringContaining("source=gelbooru"),
    ]);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => { input.dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(false);
    expect(input.value).toBe("sky -无脸 blue");
    act(() => input.click());
    outerKey.mockClear();
    press("Escape");
    expect(outerKey).not.toHaveBeenCalled();
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    act(() => input.click());
    press("ArrowDown");
    press("Tab");
    expect(input.value).toBe("sky -faceless blue");
    expect(host.querySelector('[role="listbox"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
