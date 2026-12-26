// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyThumbnail,
  clearThumbnailContentCache,
  getCachedThumbnailContent,
  inspectThumbnail,
  mayHaveTransparency,
  parseThumbnailBackground,
  setCachedThumbnailContent,
  thumbnailBackgroundColor,
  THUMBNAIL_BACKGROUNDS,
} from "../src/client/thumbnail-preferences";

beforeEach(() => {
  clearThumbnailContentCache();
});

describe("thumbnail background preference", () => {
  it("defaults missing or invalid values to automatic", () => {
    expect(parseThumbnailBackground(null)).toBe("auto");
    expect(parseThumbnailBackground("unknown")).toBe("auto");
  });

  it("accepts each supported background", () => {
    for (const background of THUMBNAIL_BACKGROUNDS) {
      expect(parseThumbnailBackground(background)).toBe(background);
    }
  });
});

describe("transparent thumbnail contrast", () => {
  it.each([
    [0, 255, "#fff"],
    [255, 255, "#111"],
    [255, 32, "#111"],
  ] as const)("contrasts gray level %i at alpha %i", (gray, alpha, expected) => {
    const content = classifyThumbnail(new Uint8ClampedArray([gray, gray, gray, alpha, 0, 0, 0, 0]));
    expect(thumbnailBackgroundColor("auto", content, "#000")).toBe(expected);
    expect(thumbnailBackgroundColor("gray", content, null)).toBe("#777");
  });

  it("keeps the palette for opaque images and the theme for colorful icons", () => {
    const opaque = classifyThumbnail(new Uint8ClampedArray([0, 0, 0, 255]));
    const color = classifyThumbnail(new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 0, 0]));
    expect(thumbnailBackgroundColor("auto", opaque, "#123")).toBe("#123");
    expect(thumbnailBackgroundColor("auto", color, null)).toBe("var(--surface-raised)");
  });
});

describe("thumbnail inspection fast paths", () => {
  it("skips formats that cannot have transparency", () => {
    expect(mayHaveTransparency("jpg")).toBe(false);
    expect(mayHaveTransparency("JPEG")).toBe(false);
    expect(mayHaveTransparency(".mp4")).toBe(false);
    expect(mayHaveTransparency("pdf")).toBe(false);
    expect(mayHaveTransparency("png")).toBe(true);
    expect(mayHaveTransparency("webp")).toBe(true);
    expect(mayHaveTransparency("gif")).toBe(true);
    expect(mayHaveTransparency("")).toBe(true);
    expect(mayHaveTransparency(undefined)).toBe(true);
  });

  it("evicts oldest entries from the bounded LRU cache and refreshes hits", () => {
    for (let i = 0; i < 2000; i += 1) {
      setCachedThumbnailContent(`k${i}`, "opaque");
    }
    // Touch k0 so k1 becomes oldest.
    expect(getCachedThumbnailContent("k0")).toBe("opaque");
    setCachedThumbnailContent("k2000", "dark");
    expect(getCachedThumbnailContent("k0")).toBe("opaque");
    expect(getCachedThumbnailContent("k1")).toBeUndefined();
    expect(getCachedThumbnailContent("k2000")).toBe("dark");
  });

  it("reuses a single offscreen canvas and clears it before each draw", () => {
    const clearRect = vi.fn();
    const drawImage = vi.fn();
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(32 * 32 * 4).fill(255) }));
    const createSpy = vi.spyOn(document, "createElement");
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ clearRect, drawImage, getImageData })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    try {
      const img = document.createElement("img");
      createSpy.mockClear();
      expect(inspectThumbnail(img)).toBe("opaque");
      expect(inspectThumbnail(img)).toBe("opaque");
      expect(createSpy.mock.calls.filter(([tag]) => tag === "canvas")).toHaveLength(1);
      expect(clearRect).toHaveBeenCalledTimes(2);
      expect(drawImage).toHaveBeenCalledTimes(2);
      expect(getImageData).toHaveBeenCalledTimes(2);
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
      createSpy.mockRestore();
    }
  });
});
