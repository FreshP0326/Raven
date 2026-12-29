import { defaultSortOrderFor, normalizeSortAndOrder } from "./gallery-display";
import type { GallerySort, GallerySortOrder, LibraryResponse, ShapeFilterKey } from "./types";

export const LAST_SEARCH_KEY_STORAGE = "viewer.search.v2:lastKey";
const SEARCH_KEY_PREFIX = "viewer.search.v2:";

export interface SavedSearchState {
  query: string;
  folder: string | null;
  sort: GallerySort;
  sortOrder?: GallerySortOrder;
  includeSubfolders: boolean;
  shapes: ShapeFilterKey[];
  customShapeWidth: string;
  customShapeHeight: string;
  color: string;
  colorAccuracy: number;
}

export function searchStorageKeyFor(library: Pick<LibraryResponse, "profileId" | "role" | "access">): string {
  const scope =
    library.role === "share" ? `share-${library.access?.shareId ?? "unknown"}` : (library.role ?? "anonymous");
  return `${SEARCH_KEY_PREFIX}${library.profileId}:${scope}`;
}

export function persistLastSearchKey(
  key: string,
  storage: Pick<Storage, "setItem"> | undefined = typeof localStorage !== "undefined" ? localStorage : undefined,
): void {
  if (!storage || !key) return;
  try {
    storage.setItem(LAST_SEARCH_KEY_STORAGE, key);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function readSavedSearchForBootstrap(
  storage: Pick<Storage, "getItem" | "length" | "key"> | undefined =
    typeof localStorage !== "undefined" ? localStorage : undefined,
): { key: string; state: Partial<SavedSearchState> } | null {
  if (!storage) return null;
  try {
    let key = storage.getItem(LAST_SEARCH_KEY_STORAGE);
    if (!key) {
      const candidates: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith(SEARCH_KEY_PREFIX) && k !== LAST_SEARCH_KEY_STORAGE) {
          candidates.push(k);
        }
      }
      if (candidates.length === 1) {
        key = candidates[0]!;
      }
    }
    if (!key) return null;
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return { key, state: parsed as Partial<SavedSearchState> };
  } catch {
    return null;
  }
}

export function buildBootstrapSearchParams(
  saved: Partial<SavedSearchState> | null,
  options: { pageLimit: number; tier: string; skipFolders: boolean; shuffleSeed: number },
): URLSearchParams {
  const params = new URLSearchParams({
    limit: String(options.pageLimit),
    tier: options.tier,
  });
  if (options.skipFolders) params.set("skipFolders", "1");
  if (!saved) return params;

  const normalized = normalizeSortAndOrder(saved.sort, saved.sortOrder);
  if (normalized.sort !== "newest") params.set("sort", normalized.sort);
  if (normalized.sort !== "random" && normalized.sortOrder !== defaultSortOrderFor(normalized.sort)) {
    params.set("order", normalized.sortOrder);
  }
  if (normalized.sort === "random") {
    params.set("randomSeed", String(options.shuffleSeed));
  }
  if (typeof saved.query === "string" && saved.query.trim()) {
    params.set("q", saved.query.trim());
  }
  if (typeof saved.folder === "string" && saved.folder) {
    params.set("folder", saved.folder);
    params.set("type", "all");
    if (saved.includeSubfolders) params.set("includeSubfolders", "true");
  }
  if (Array.isArray(saved.shapes) && saved.shapes.length > 0) {
    params.set("shape", saved.shapes.join(","));
    if (saved.shapes.includes("custom") && saved.customShapeWidth && saved.customShapeHeight) {
      params.set("shapeWidth", saved.customShapeWidth);
      params.set("shapeHeight", saved.customShapeHeight);
    }
  }
  if (typeof saved.color === "string" && saved.color) {
    params.set("color", saved.color);
    if (saved.color.startsWith("#") && typeof saved.colorAccuracy === "number") {
      params.set("colorAccuracy", String(saved.colorAccuracy));
    }
  }
  return params;
}
