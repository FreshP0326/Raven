// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getTagIndex,
  matchTopTags,
  normalizeTagKey,
  tagCollator,
} from "../src/client/tag-index";
import { TagManagerModal } from "../src/client/components/TagManagerModal";
import { GalleryTagInput } from "../src/client/components/GalleryTagInput";
import { TagChipsEditor } from "../src/client/components/TagChipsEditor";
import { GalleryTile } from "../src/client/components/GalleryTile";
import { CreatorEditor } from "../src/client/components/CreatorRows";
import { CreatorTaskLog } from "../src/client/components/CreatorTaskLog";
import { SimilarityReview } from "../src/client/components/SimilarityReview";
import { OnlineGallery } from "../src/client/components/OnlineGallery";
import {
  CREATOR_SUMMARY_CACHE_LIMIT,
  clearCreatorSummaryCache,
  creatorSummary,
  rememberCreator,
  rememberCreatorDirectory,
} from "../src/client/components/creator-summary";
import {
  buildAdaptiveLayout,
  buildGridLayout,
  buildIncrementalLayout,
  buildListLayout,
  buildWaterfallLayout,
  type IncrementalLayoutState,
  type LayoutMode,
} from "../src/client/layouts";
import { DEFAULT_GALLERY_DISPLAY_PREFERENCES } from "../src/client/gallery-display";
import {
  clearThumbnailContentCache,
  getCachedThumbnailContent,
  needsThumbnailInspection,
  thumbnailBackgroundColor,
  type ThumbnailBackground,
} from "../src/client/thumbnail-preferences";
import type { Folder, GalleryItem, TagSummary } from "../src/client/types";
import type { CreatorDirectory, CreatorTaskList } from "../src/server/vault/index";

const noop = () => {};

const canvasDrawImage = vi.fn();
const canvasClearRect = vi.fn();
let currentPixels = new Uint8ClampedArray(32 * 32 * 4).fill(0);
const canvasGetImageData = vi.fn(() => ({ data: currentPixels }));
let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
let origRO: typeof ResizeObserver | undefined;
let origShowModal: typeof HTMLDialogElement.prototype.showModal | undefined;
let origClose: typeof HTMLDialogElement.prototype.close | undefined;

function makeGalleryItem(id: string, ext: string): GalleryItem {
  return {
    id,
    name: id,
    ext,
    size: 1000,
    width: 800,
    height: 600,
    aspectRatio: 800 / 600,
    mediaType: "image",
    previewCapability: "native-image",
    modificationTime: 100,
    btime: 100,
    rating: 0,
    star: false,
    palette: "#112233",
  };
}

function renderTile(item: GalleryItem, thumbnailBackground: ThumbnailBackground) {
  return createElement(GalleryTile, {
    key: item.id,
    item,
    index: 0,
    x: 0,
    y: 0,
    width: 200,
    height: 150,
    isAboveFold: false,
    isListView: false,
    isGridView: true,
    hasFooter: false,
    footerHeight: 0,
    selectionMode: false,
    isSelected: false,
    isFocused: false,
    isPulsing: false,
    isContextTarget: false,
    compareRole: undefined,
    isCompareDisabled: false,
    canEditBookmarks: false,
    hasContextMenu: false,
    draggable: false,
    originalsAllowed: true,
    display: DEFAULT_GALLERY_DISPLAY_PREFERENCES,
    thumbnailBackground,
    thumbnailState: undefined,
    thumbnailRetryVersion: 0,
    mediaAccess: null,
    effectiveMediaTier: "desktop",
    effectiveThumbnailWidth: 360,
    supportsThumbnailVariants: true,
    fontSampleText: "",
    onImageError: noop,
    onPointerDown: noop,
    onMouseEnter: noop,
    onMouseLeave: noop,
    onMouseDown: noop,
    onAuxClick: noop,
    onClick: noop,
    onDoubleClick: noop,
    onKeyDown: noop,
    onContextMenu: noop,
    onDragStart: noop,
    onDragEnd: noop,
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearThumbnailContentCache();
  clearCreatorSummaryCache();
  canvasDrawImage.mockClear();
  canvasClearRect.mockClear();
  canvasGetImageData.mockClear();
  currentPixels = new Uint8ClampedArray(32 * 32 * 4).fill(0);
  origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    clearRect: canvasClearRect,
    drawImage: canvasDrawImage,
    getImageData: canvasGetImageData,
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  origRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  origShowModal = HTMLDialogElement.prototype.showModal;
  origClose = HTMLDialogElement.prototype.close;
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = origGetContext;
  if (origRO) globalThis.ResizeObserver = origRO;
  if (origShowModal) HTMLDialogElement.prototype.showModal = origShowModal;
  if (origClose) HTMLDialogElement.prototype.close = origClose;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("tag-index WeakMap cache and Unicode correctness", () => {
  it("caches by array reference, handles empty/combining Unicode tags, and matches zh-CN collator", () => {
    const tags: TagSummary[] = [
      { tag: "  ", count: 2 },
      { tag: "", count: 1 },
      { tag: "\u00a0", count: 3 },
      { tag: "Cafe\u0301", count: 10 },
      { tag: "ＡＢＣ", count: 7 },
      { tag: "ｱｲｳ", count: 5 },
      { tag: "蓝天", count: 8 },
      { tag: "白云", count: 8 },
    ];
    const index1 = getTagIndex(tags);
    const index2 = getTagIndex(tags);
    expect(index2).toBe(index1);

    const copy = tags.slice();
    const index3 = getTagIndex(copy);
    expect(index3).not.toBe(index1);

    expect(normalizeTagKey("")).toBe("");
    expect(normalizeTagKey("   ")).toBe("");
    expect(normalizeTagKey("\u00a0")).toBe("");
    expect(normalizeTagKey("Cafe\u0301")).toBe("caf\u00e9");
    expect(normalizeTagKey("Caf\u00e9")).toBe("caf\u00e9");
    expect(normalizeTagKey("ＡＢＣ")).toBe("abc");
    expect(normalizeTagKey("ｱｲｳ")).toBe("アイウ");

    const byName = index1.getSortedByName();
    expect(index1.getSortedByName()).toBe(byName);
    expect(byName.map((entry) => entry.tag)).toEqual(
      tags.map((t) => t.tag).sort((a, b) => tagCollator.compare(a, b)),
    );

    const byCount = index1.getSortedByCount();
    expect(index1.getSortedByCount()).toBe(byCount);
    expect(byCount.map((entry) => entry.tag)).toEqual(
      tags.slice().sort((a, b) => b.count - a.count || tagCollator.compare(a.tag, b.tag)).map((t) => t.tag),
    );
  });

  it("matches top-N tags accurately across 50,000 synthetic tags", () => {
    const tags: TagSummary[] = Array.from({ length: 50_000 }, (_, i) => ({
      tag: i % 5 === 0 ? `タグ_${i}_画風` : `blue_tag_${i}`,
      count: i, // Intentionally unsorted to verify sortByCount path.
    }));
    const index = getTagIndex(tags);
    const prefix = matchTopTags(index, "blue_tag_4999", { mode: "startsWith", limit: 5, sortByCount: true });
    expect(prefix.map((t) => t.tag)).toEqual([
      "blue_tag_49999",
      "blue_tag_49998",
      "blue_tag_49997",
      "blue_tag_49996",
      "blue_tag_49994",
    ]);

    const excluded = new Set(["blue_tag_49999"]);
    const fuzzy = matchTopTags(index, "4999", { mode: "includes", limit: 3, excludeKeys: excluded, sortByCount: true });
    expect(fuzzy.map((t) => t.tag)).toEqual(["blue_tag_49998", "blue_tag_49997", "blue_tag_49996"]);
    expect(matchTopTags(index, "blue", { limit: 0 })).toEqual([]);
  });
});

describe("tag UI integrations", () => {
  it("supports combining Unicode filtering and sort toggling in TagManagerModal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          tags: [
            { tag: "", count: 1 },
            { tag: "Cafe\u0301", count: 10 },
            { tag: "ＡＢＣ", count: 5 },
            { tag: "蓝天", count: 20 },
          ],
          groups: [{ id: "g1", name: "常用", color: "blue", tags: ["Caf\u00e9"] }],
          totalTaggedItems: 35,
          totalUntaggedItems: 2,
        }),
      ),
    );
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(TagManagerModal, {
            isAdmin: true,
            profileId: "p1",
            onClose: noop,
            onSelectTag: noop,
            onSelectUntagged: noop,
            onTagsMutated: noop,
            onNotify: noop,
          }),
        );
      });
      const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
      setInputValue(search, "caf\u00e9");
      expect(host.textContent).toContain("Cafe\u0301");
      const sort = host.querySelector<HTMLSelectElement>("select.tag-manager-sort")!;
      act(() => {
        sort.value = "name";
        sort.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(host.textContent).toContain("Cafe\u0301");
      setInputValue(search, "abc");
      expect(host.textContent).toContain("ＡＢＣ");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("matches combining Unicode local tags with top-10 count ordering in GalleryTagInput", async () => {
    vi.useFakeTimers();
    const localTags: TagSummary[] = Array.from({ length: 15 }, (_, i) => ({
      tag: `Cafe\u0301_${i}`,
      count: i + 1,
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/tags") return Response.json({ tags: localTags });
        return Response.json([]);
      }),
    );
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(GalleryTagInput, {
            source: "danbooru",
            label: "Danbooru",
            query: "caf\u00e9",
            fuzzy: true,
            suggestions: { local: true, dictionary: false, online: false },
            onChange: noop,
          }),
        );
      });
      const input = host.querySelector("input")!;
      act(() => {
        input.setSelectionRange(4, 4);
        input.focus();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      const options = [...host.querySelectorAll('[role="option"]')].map((el) =>
        el.querySelector(".online-tag-suggestion-name")?.textContent,
      );
      expect(options).toHaveLength(10);
      expect(options[0]).toBe("Cafe\u0301_14");
      expect(options[9]).toBe("Cafe\u0301_5");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("deduplicates combining Unicode tags and shares WeakMap index across 50 TagChipsEditor remounts", () => {
    const sharedAllTags: TagSummary[] = Array.from({ length: 2_000 }, (_, i) => ({
      tag: i === 0 ? "Cafe\u0301" : `tag_${i}`,
      count: 2_000 - i,
    }));
    const onChange = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const initialIndex = getTagIndex(sharedAllTags);
    try {
      for (let i = 0; i < 50; i += 1) {
        act(() => {
          root.render(
            createElement(TagChipsEditor, {
              key: i,
              tags: ["Caf\u00e9"],
              allTags: sharedAllTags,
              editable: true,
              onChange,
            }),
          );
        });
      }
      expect(getTagIndex(sharedAllTags)).toBe(initialIndex);
      const input = host.querySelector<HTMLInputElement>("input.tag-add-input")!;
      setInputValue(input, "Cafe\u0301");
      act(() => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("GalleryTile canvas readback gating", () => {
  it("skips getImageData for 500 PNG tiles under theme and probes immediately when switching to grid or auto", () => {
    vi.useFakeTimers();
    expect(needsThumbnailInspection("theme")).toBe(false);
    expect(needsThumbnailInspection("auto")).toBe(true);
    expect(needsThumbnailInspection("grid")).toBe(true);

    // 500 PNG tiles under "theme" -> 0 readbacks.
    const pngItems = Array.from({ length: 500 }, (_, i) => makeGalleryItem(`png-${i}`, "png"));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(createElement("div", null, ...pngItems.map((item) => renderTile(item, "theme"))));
      });
      for (const img of host.querySelectorAll("img")) {
        Object.defineProperty(img, "complete", { configurable: true, get: () => true });
        Object.defineProperty(img, "naturalWidth", { configurable: true, get: () => 200 });
        act(() => {
          img.dispatchEvent(new Event("load"));
        });
      }
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(canvasGetImageData).toHaveBeenCalledTimes(0);
      expect(canvasDrawImage).toHaveBeenCalledTimes(0);
      expect(host.querySelector<HTMLElement>(".tile-media")?.style.background).toBe("var(--surface-raised)");

      // Single-tile mid-session state switch: "theme" -> "grid" -> "auto" (white transparent stroke -> #111).
      const single = makeGalleryItem("switch-png", "png");
      currentPixels = new Uint8ClampedArray(32 * 32 * 4);
      currentPixels[0] = 255;
      currentPixels[1] = 255;
      currentPixels[2] = 255;
      currentPixels[3] = 200; // translucent white stroke -> classified "light"
      act(() => {
        root.render(renderTile(single, "theme"));
      });
      const img = host.querySelector("img")!;
      Object.defineProperty(img, "complete", { configurable: true, get: () => true });
      Object.defineProperty(img, "naturalWidth", { configurable: true, get: () => 200 });
      act(() => {
        img.dispatchEvent(new Event("load"));
        vi.advanceTimersByTime(50);
      });
      expect(canvasGetImageData).toHaveBeenCalledTimes(0);

      act(() => {
        root.render(renderTile(single, "grid"));
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(canvasGetImageData).toHaveBeenCalledTimes(1);
      // jsdom's cssstyle ignores repeating-conic-gradient on style.background; verify cached probe & helper output directly.
      expect(getCachedThumbnailContent("switch-png:100:performance:0")).toBe("light");
      expect(thumbnailBackgroundColor("grid", "light", "#112233")).toContain("repeating-conic-gradient");

      act(() => {
        root.render(renderTile(single, "auto"));
      });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(canvasGetImageData).toHaveBeenCalledTimes(1);
      expect(host.querySelector<HTMLElement>(".tile-media")?.style.background).toBe("rgb(17, 17, 17)");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("layouts.ts O(N) incremental builder", () => {
  it("matches full rebuilds bit-for-bit across 30,000 items / 500 pages and guards re-branching", () => {
    const items = Array.from({ length: 30_000 }, (_, i) => ({
      aspectRatio: [0.4, 0.75, 1, 1.33, 1.8, 3.2][i % 6],
    }));
    const options = { gap: 6, padding: 12, targetSize: 196, minColumns: 1, maxItemsPerRow: 6, footerHeight: 24 };
    const builders = {
      waterfall: buildWaterfallLayout,
      adaptive: buildAdaptiveLayout,
      grid: buildGridLayout,
      list: buildListLayout,
    } as const;

    for (const mode of ["waterfall", "adaptive"] as LayoutMode[]) {
      let state: IncrementalLayoutState | null = null;
      for (let page = 1; page <= 500; page += 1) {
        state = buildIncrementalLayout(mode, items.slice(0, page * 60), 1280, options, state);
      }
      expect(state!.layout).toEqual(builders[mode](items, 1280, options));
    }

    // Re-branching from an earlier state whose tiles array was already mutated must rebuild cleanly.
    const sample = items.slice(0, 120);
    const base = buildIncrementalLayout("waterfall", sample.slice(0, 60), 1280, options, null);
    const branchA = buildIncrementalLayout("waterfall", sample, 1280, options, base);
    const branchB = buildIncrementalLayout("waterfall", sample.slice(0, 90), 1280, options, base);
    expect(branchA.layout).toEqual(builders.waterfall(sample, 1280, options));
    expect(branchB.layout).toEqual(builders.waterfall(sample.slice(0, 90), 1280, options));

    for (const mode of ["grid", "list"] as LayoutMode[]) {
      let state: IncrementalLayoutState | null = null;
      for (const count of [60, 180, 300]) {
        state = buildIncrementalLayout(mode, items.slice(0, count), 1280, options, state);
        expect(state.layout).toEqual(builders[mode](items.slice(0, count), 1280, options));
      }
      const shrunk = buildIncrementalLayout(mode, items.slice(0, 40), 1280, options, state);
      expect(shrunk.layout).toEqual(builders[mode](items.slice(0, 40), 1280, options));
    }
  });
});

describe("memoized folder options and virtualized lists", () => {
  it("renders 3,042 nested folder options cleanly in OnlineGallery target picker", async () => {
    const folders: Folder[] = Array.from({ length: 1_014 }, (_, i) => ({
      id: `f-${i}`,
      name: `Root ${i}`,
      children: [
        {
          id: `f-${i}-a`,
          name: `Child A ${i}`,
          children: [{ id: `f-${i}-b`, name: `Leaf ${i}`, children: [] }],
        },
      ],
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/tags") return Response.json({ tags: [] });
        if (url.includes("/settings")) return Response.json({ configured: { pixiv: false, danbooru: false, gelbooru: false } });
        if (url.includes("/search?")) {
          return Response.json({
            items: [
              {
                id: "1",
                source: "danbooru",
                title: "Post 1",
                author: "artist",
                tags: ["sky"],
                width: 800,
                height: 600,
                thumbnailUrl: "https://example.com/t.jpg",
                imageUrl: "https://example.com/i.jpg",
                originalUrl: "https://example.com/p/1",
              },
            ],
          });
        }
        return Response.json({});
      }),
    );
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1000 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(OnlineGallery, {
            vault: true,
            profileId: "p1",
            folders,
            onClose: noop,
            onImported: noop,
          }),
        );
      });
      await act(async () => {
        host.querySelector<HTMLFormElement>("form.online-gallery-search")!.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      act(() => {
        host.querySelector<HTMLButtonElement>(".online-gallery-tile-open")!.click();
      });
      act(() => {
        host.querySelector<HTMLButtonElement>(".online-import-button")!.click();
      });
      const select = host.querySelector<HTMLSelectElement>(".online-target-dialog select")!;
      expect(select.querySelectorAll("option")).toHaveLength(3_043);
      act(() => {
        select.value = "f-10-b";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(select.value).toBe("f-10-b");
      const creatorCheckbox = host.querySelector<HTMLInputElement>('.online-target-dialog input[type="checkbox"]')!;
      act(() => {
        creatorCheckbox.click();
      });
      expect(select.querySelectorAll("option")).toHaveLength(3_043);
    } finally {
      act(() => root.unmount());
      host.remove();
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight);
    }
  });

  it("virtualizes CreatorEditor with 2,000 creators and resets scroll on dynamic filter", () => {
    const directory = {
      creators: Array.from({ length: 2_000 }, (_, i) => ({
        id: `c-${i}`,
        name: i === 1_999 ? "UniqueTargetZebra" : `Creator ${i}`,
        topic: false,
        groups: [],
        favorite: false,
        subscribed: true,
        avatar: null,
        unread: 0,
        works: 1,
      })),
      groups: [],
    } as unknown as CreatorDirectory;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          createElement(CreatorEditor, {
            value: { id: "g-1", name: "Group 1", kind: "members" },
            directory,
            profileId: "p1",
            close: noop,
            done: noop,
          }),
        );
      });
      const rows = host.querySelectorAll(".ctx-people label");
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThan(40);

      const listEl = host.querySelector<HTMLDivElement>(".ctx-people")!;
      listEl.scrollTop = 500;
      const filterInput = host.querySelector<HTMLInputElement>('input[placeholder="搜索创作者"]')!;
      setInputValue(filterInput, "uniquetarget");
      expect(listEl.scrollTop).toBe(0);
      const filteredRows = host.querySelectorAll(".ctx-people label");
      expect(filteredRows).toHaveLength(1);
      expect(filteredRows[0]?.textContent).toContain("UniqueTargetZebra");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("virtualizes expanded SyncBatch with 2,000 tasks and keeps search matches visible", () => {
    const batch = "b".repeat(32);
    const tasks: CreatorTaskList = {
      tasks: Array.from({ length: 2_000 }, (_, id) => ({
        id: id + 1,
        kind: "sync",
        target: String(id + 1),
        title: `Artist ${id + 1}`,
        state: id === 0 ? "running" : "queued",
        updated: Date.now(),
        detail: id === 0 ? "正在下载" : "排队中",
        batch,
        scheduled: null,
      })),
      plans: [],
      progress: undefined,
      parallelism: 2,
      window: { start: 0, end: 0 },
      defaults: { format: "webp", quality: 80, effort: 4, minBytes: 0, minSaving: 0, replace: false },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(
          createElement(CreatorTaskLog, {
            names: new Map(),
            profileId: "p1",
            mediaAccess: null,
            tasks,
            busy: false,
            scope: "全部",
            filter: "",
            select: noop,
            run: vi.fn(async () => {}),
          }),
        );
      });
      act(() => {
        host.querySelector<HTMLButtonElement>(".batch-toggle")!.click();
      });
      const rendered = host.querySelectorAll(".sync-batch-item");
      expect(rendered.length).toBeGreaterThan(0);
      expect(rendered.length).toBeLessThan(40);

      act(() => {
        root.render(
          createElement(CreatorTaskLog, {
            names: new Map(),
            profileId: "p1",
            mediaAccess: null,
            tasks,
            busy: false,
            scope: "全部",
            filter: "artist 1999",
            select: noop,
            run: vi.fn(async () => {}),
          }),
        );
      });
      const matched = host.querySelector('[data-match="true"]');
      expect(matched?.textContent).toContain("Artist 1999");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("virtualizes SimilarityReview with 2,000 groups, handles threshold narrowing, and navigates via arrow keys", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ tags: [], folders: [], annotation: "" })));
    const groups = Array.from({ length: 2_000 }, (_, i) => ({
      id: `g-${i}`,
      folderId: "all",
      folderName: "All",
      representativeId: `a-${i}`,
      threshold: 90,
      items: [
        { id: `a-${i}`, name: `a-${i}`, width: 1000, height: 1000, size: 1000, ext: "png", rating: 0, score: 100, modificationTime: 1 },
        { id: `b-${i}`, name: `b-${i}`, width: 1000, height: 1000, size: 900, ext: "png", rating: 0, score: i < 5 ? 99 : 92, modificationTime: 1 },
      ],
    }));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(SimilarityReview, {
            mediaAccess: null,
            onClose: noop,
            onMerged: noop,
            result: {
              mode: "manual",
              folderId: "all",
              folders: [],
              scannedItems: 4_000,
              runId: "r1",
              threshold: 90,
              finishedAt: "",
              groups,
            },
          }),
        );
      });
      const entries = host.querySelectorAll(".sr-entry");
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.length).toBeLessThan(40);

      // Keyboard navigation moves active group cleanly.
      const dialog = host.querySelector<HTMLDialogElement>("dialog.sr-review")!;
      act(() => {
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      });
      expect(host.querySelector(".sr-entry.active")?.textContent).toContain("第 2 组");

      // Narrowing threshold resets stuck scroll offset and renders the surviving groups.
      const nav = host.querySelector<HTMLElement>("nav")!;
      nav.scrollTop = 10_000;
      const range = host.querySelector<HTMLInputElement>('input[type="range"]')!;
      setInputValue(range, "98");
      expect(nav.scrollTop).toBe(0);
      expect(host.querySelectorAll(".sr-entry")).toHaveLength(5);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("creator-summary cache sizing and isolation", () => {
  it("retains 100% of 2,000 creators, isolates profiles, and enforces the 4,096 cap", () => {
    expect(CREATOR_SUMMARY_CACHE_LIMIT).toBe(4096);
    const creators2k = Array.from({ length: 2_000 }, (_, i) => ({
      id: `c-${i}`,
      name: `Creator ${i}`,
      avatar: { kind: "asset" as const, id: `a-${i}`, mtime: 100 },
      groups: [],
      favorite: false,
      subscribed: true,
      topic: false,
      unread: 0,
      works: 1,
    }));
    rememberCreatorDirectory("profile-a", { creators: creators2k, groups: [] } as Parameters<typeof rememberCreatorDirectory>[1]);
    let hits = 0;
    for (let i = 0; i < 2_000; i += 1) {
      if (creatorSummary("profile-a", `c-${i}`)) hits += 1;
    }
    expect(hits).toBe(2_000);

    // Cross-profile isolation including optional/absent profileId.
    rememberCreator("profile-a", "shared", { avatar: { kind: "asset", id: "pa", mtime: 1 }, lastSync: "2026-01-01" });
    rememberCreator("profile-b", "shared", { avatar: { kind: "asset", id: "pb", mtime: 2 }, lastSync: "2026-01-02" });
    rememberCreator(undefined, "shared", { avatar: { kind: "asset", id: "pn", mtime: 3 }, lastSync: "2026-01-03" });
    expect(creatorSummary("profile-a", "shared")?.lastSync).toBe("2026-01-01");
    expect(creatorSummary("profile-b", "shared")?.lastSync).toBe("2026-01-02");
    expect(creatorSummary(null, "shared")?.lastSync).toBe("2026-01-03");
    expect(creatorSummary("profile-c", "shared")).toBeUndefined();

    // Eviction enforces 4096 cap.
    clearCreatorSummaryCache();
    for (let i = 0; i < CREATOR_SUMMARY_CACHE_LIMIT; i += 1) {
      rememberCreator("p", `k-${i}`, { avatar: null, lastSync: String(i) });
    }
    expect(creatorSummary("p", "k-0")?.lastSync).toBe("0"); // Touched -> kept.
    rememberCreator("p", "k-overflow", { avatar: null, lastSync: "new" });
    expect(creatorSummary("p", "k-0")?.lastSync).toBe("0");
    expect(creatorSummary("p", "k-1")).toBeUndefined();
    expect(creatorSummary("p", "k-overflow")?.lastSync).toBe("new");
  });
});

describe("lucide-react tree-shaking guard", () => {
  it("avoids wildcard lucide-react imports in Lightbox.tsx and CreatorRows.tsx", () => {
    for (const rel of ["src/client/components/Lightbox.tsx", "src/client/components/CreatorRows.tsx"]) {
      const content = readFileSync(resolve(process.cwd(), rel), "utf8");
      expect(content).not.toMatch(/import\s+\*\s+as\s+\w+\s+from\s+["']lucide-react["']/);
    }
  });
});
