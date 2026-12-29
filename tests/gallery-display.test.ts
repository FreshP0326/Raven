import { describe, expect, it } from "vitest";
import {
  DEFAULT_GALLERY_DISPLAY_PREFERENCES,
  cardFooterHeight,
  defaultSortOrderFor,
  formatCardSubtitle,
  formatCardTitle,
  normalizeGalleryDisplayPreferences,
  normalizeSortAndOrder,
} from "../src/client/gallery-display";
import { galleryPageParams } from "../src/client/gallery-query";

describe("gallery-display helpers", () => {
  it("normalizes defaults and migrates legacy oldest sort", () => {
    expect(normalizeGalleryDisplayPreferences(null)).toEqual(DEFAULT_GALLERY_DISPLAY_PREFERENCES);
    expect(normalizeGalleryDisplayPreferences({
      thumbnailQuality: "quality",
      showName: true,
      showExt: true,
      showFormatBadge: true,
      showAnnotationCount: false,
      showSubtitle: true,
      subtitleField: "size",
    })).toEqual({
      thumbnailQuality: "quality",
      showName: true,
      showExt: true,
      showFormatBadge: true,
      showAnnotationCount: false,
      showSubtitle: true,
      subtitleField: "size",
    });
    expect(normalizeGalleryDisplayPreferences({ thumbnailQuality: "ultra", subtitleField: "bogus" }))
      .toEqual(DEFAULT_GALLERY_DISPLAY_PREFERENCES);

    expect(normalizeSortAndOrder("oldest", undefined)).toEqual({ sort: "newest", sortOrder: "asc" });
    expect(normalizeSortAndOrder("published", undefined)).toEqual({ sort: "published", sortOrder: "desc" });
    expect(normalizeSortAndOrder("name", undefined)).toEqual({ sort: "name", sortOrder: "asc" });
    expect(normalizeSortAndOrder("size", undefined)).toEqual({ sort: "size", sortOrder: "desc" });
    expect(normalizeSortAndOrder("size", "asc")).toEqual({ sort: "size", sortOrder: "asc" });
    expect(normalizeSortAndOrder("unknown", "bad")).toEqual({ sort: "newest", sortOrder: "desc" });
    expect(defaultSortOrderFor("ext")).toBe("asc");
    expect(defaultSortOrderFor("rating")).toBe("desc");
  });

  it("computes footer heights and formats card titles and subtitles", () => {
    expect(cardFooterHeight({ showName: false, showSubtitle: false })).toBe(0);
    expect(cardFooterHeight({ showName: true, showSubtitle: false })).toBe(26);
    expect(cardFooterHeight({ showName: false, showSubtitle: true })).toBe(24);
    expect(cardFooterHeight({ showName: true, showSubtitle: true })).toBe(44);

    expect(formatCardTitle({ name: "夏至", ext: "png" }, false)).toBe("夏至");
    expect(formatCardTitle({ name: "夏至", ext: "png" }, true)).toBe("夏至.png");
    expect(formatCardTitle({ name: "夏至.PNG", ext: "png" }, true)).toBe("夏至.PNG");

    const sample = {
      width: 2240,
      height: 1600,
      size: 2 * 1024 * 1024,
      rating: 4,
      modificationTime: Date.UTC(2026, 4, 15),
      btime: Date.UTC(2025, 0, 9),
      ext: "psd",
    };
    expect(formatCardSubtitle(sample, "dimensions")).toBe("2240 × 1600");
    expect(formatCardSubtitle(sample, "size")).toBe("2.0 MB");
    expect(formatCardSubtitle(sample, "rating")).toBe("★★★★ 4");
    expect(formatCardSubtitle({ ...sample, rating: 0 }, "rating")).toBe("未评分");
    expect(formatCardSubtitle(sample, "added")).toBe("2026/05/15");
    expect(formatCardSubtitle(sample, "created")).toBe("2025/01/09");
    expect(formatCardSubtitle(sample, "ext")).toBe("PSD");
  });

  it("omits default sort order in galleryPageParams so bootstrap cache still hits", () => {
    const base = {
      creatorQuery: "",
      creatorMode: false,
      activeWork: null,
      shuffleSeed: 42,
      folder: null,
      includeSubfolders: false,
      trashView: false,
      debouncedQuery: "",
      shapes: [],
      customShapeWidth: "",
      customShapeHeight: "",
      appliedColor: "",
      appliedColorAccuracy: 20,
      cursor: null,
    };
    const creator = { ...base, creatorMode: true, creatorQuery: "creators=one", sort: "published", sortOrder: "desc" } as const;
    expect(galleryPageParams(creator, true).get("limit")).toBe("24");
    expect(galleryPageParams({ ...creator, cursor: "next" }, false).get("limit")).toBe("60");
    expect(galleryPageParams({ ...creator, creatorQuery: "creators=one,two" }, true).get("limit")).toBe("60");
    expect(galleryPageParams({ ...base, sort: "newest", sortOrder: "desc" }, true).get("order")).toBeNull();
    expect(galleryPageParams({ ...base, sort: "newest", sortOrder: "asc" }, true).get("order")).toBe("asc");
    expect(galleryPageParams({ ...base, sort: "name", sortOrder: "asc" }, true).get("order")).toBeNull();
    expect(galleryPageParams({ ...base, sort: "name", sortOrder: "desc" }, true).get("order")).toBe("desc");
    expect(galleryPageParams({ ...base, sort: "random", sortOrder: "asc" }, true).get("order")).toBeNull();
  });
});
