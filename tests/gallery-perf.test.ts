// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Gallery } from "../src/client/components/Gallery";
import { DEFAULT_GALLERY_DISPLAY_PREFERENCES } from "../src/client/gallery-display";
import { clearThumbnailContentCache } from "../src/client/thumbnail-preferences";
import { DEFAULT_CONTROL_PREFERENCES, DEFAULT_PREVIEW_PREFERENCES } from "../src/client/ui-preferences";
import type { GalleryItem } from "../src/client/types";

function makeItem(id: string, ext: string): GalleryItem {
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

let origRO: typeof ResizeObserver | undefined;
let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
let origClientWidth: PropertyDescriptor | undefined;
let origClientHeight: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearThumbnailContentCache();
  origRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1000 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("gallery-scroll") ? 800 : 0;
    },
  });
  origGetContext = HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = origGetContext;
  if (origRO) globalThis.ResizeObserver = origRO;
  if (origClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", origClientWidth);
  if (origClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("skips inspectThumbnail for jpg items and does not re-inspect png items across Gallery re-renders", () => {
  vi.useFakeTimers();
  const drawImage = vi.fn();
  const clearRect = vi.fn();
  const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(32 * 32 * 4).fill(255) }));
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ clearRect, drawImage, getImageData })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

  const items = [makeItem("photo-1", "jpg"), makeItem("photo-2", "jpeg"), makeItem("icon-1", "png")];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  const renderGallery = (selectedIds: ReadonlySet<string>) => {
    act(() => {
      root.render(
        createElement(Gallery, {
          originalsAllowed: true,
          thumbnailWidth: null,
          thumbnailBackground: "auto",
          supportsThumbnailVariants: true,
          items,
          hasMore: false,
          loading: false,
          onLoadMore: () => {},
          onSelect: () => {},
          onOpenExternal: () => {},
          onOpenDefaultApp: () => {},
          onMiddleClickPlugin: () => {},
          controls: DEFAULT_CONTROL_PREFERENCES,
          previewPreferences: DEFAULT_PREVIEW_PREFERENCES,
          keyboardShortcutsBlocked: false,
          mediaAccess: null,
          onRefreshMediaAccess: async () => null,
          viewMode: "grid",
          display: DEFAULT_GALLERY_DISPLAY_PREFERENCES,
          scrollResetKey: "k1",
          onAtTopChange: () => {},
          selectionMode: false,
          selectedIds,
          onToggleSelected: () => {},
          onMarqueeSelect: () => {},
          onContextItem: null,
          emptyStateAction: null,
          sourceFolderId: null,
          onItemDragStart: null,
          onItemDragEnd: null,
        }),
      );
    });
  };

  try {
    renderGallery(new Set());
    const imgs = [...host.querySelectorAll("img")];
    expect(imgs).toHaveLength(3);
    for (const img of imgs) {
      Object.defineProperty(img, "complete", { configurable: true, get: () => true });
      Object.defineProperty(img, "naturalWidth", { configurable: true, get: () => 200 });
      act(() => {
        img.dispatchEvent(new Event("load"));
      });
    }
    act(() => {
      vi.advanceTimersByTime(50);
    });
    // Only the single .png item should be inspected; both .jpg/.jpeg items are skipped.
    expect(getImageData).toHaveBeenCalledTimes(1);

    // Re-render Gallery multiple times with unrelated selection updates.
    renderGallery(new Set(["photo-1"]));
    renderGallery(new Set(["photo-2"]));
    renderGallery(new Set());
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(getImageData).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
