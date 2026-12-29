import { defaultSortOrderFor } from "./gallery-display";
import { detectClientMediaTier } from "./media";
import type { GallerySort, GallerySortOrder, ShapeFilterKey } from "./types";

interface GalleryQuery {
  creatorQuery: string;
  creatorMode: boolean;
  activeWork: string | null;
  sort: GallerySort;
  sortOrder: GallerySortOrder;
  shuffleSeed: number;
  folder: string | null;
  includeSubfolders: boolean;
  trashView: boolean;
  debouncedQuery: string;
  shapes: ShapeFilterKey[];
  customShapeWidth: string;
  customShapeHeight: string;
  appliedColor: string;
  appliedColorAccuracy: number;
  cursor: string | null;
}

export function galleryPageParams({
  creatorQuery, creatorMode, activeWork, sort, sortOrder, shuffleSeed, folder, includeSubfolders, trashView,
  debouncedQuery, shapes, customShapeWidth, customShapeHeight, appliedColor, appliedColorAccuracy, cursor,
}: GalleryQuery, reset: boolean) {
  const tier = detectClientMediaTier();
  let lowZoom = false;
  if (tier !== "compact" && typeof localStorage !== "undefined") {
    try {
      const zoom = Number(localStorage.getItem("raven-gallery-zoom"));
      lowZoom = Number.isFinite(zoom) && zoom > 0 && zoom <= 70;
    } catch { /* ignore */ }
  }
  const params = new URLSearchParams(creatorQuery);
  const people = params.get("creators");
  const firstCreatorPage = reset && people && !people.includes(",") && !lowZoom;
  const pageLimit = tier === "compact" || firstCreatorPage ? 24 : reset && sort === "random" ? 32 : lowZoom ? 120 : 60;
  params.set("limit", String(pageLimit));
  params.set("sort", sort);
  if (sort !== "random" && sortOrder !== defaultSortOrderFor(sort)) {
    params.set("order", sortOrder);
  }
  if (tier === "compact") params.set("tier", "compact");
  const targetFolder = trashView || creatorMode ? null : folder;
  if (!reset && cursor) params.set("cursor", cursor);
  if (!activeWork && debouncedQuery) params.set("q", debouncedQuery);
  if (trashView) params.set("trash", "true");
  if (targetFolder) {
    params.set("folder", targetFolder);
    params.set("type", "all");
  }
  if (targetFolder && includeSubfolders) params.set("includeSubfolders", "true");
  if (sort === "random") params.set("randomSeed", String(shuffleSeed));
  if (!activeWork && shapes.length > 0) params.set("shape", shapes.join(","));
  if (shapes.includes("custom") && customShapeWidth && customShapeHeight) {
    params.set("shapeWidth", customShapeWidth);
    params.set("shapeHeight", customShapeHeight);
  }
  if (!activeWork && appliedColor) params.set("color", appliedColor);
  if (appliedColor.startsWith("#")) params.set("colorAccuracy", String(appliedColorAccuracy));
  return params;
}
