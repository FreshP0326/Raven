import type { ItemPage } from "./types";

export const firstPageCache = new Map<string, ItemPage>();

export function cacheFirstPage(key: string, page: ItemPage): void {
  firstPageCache.delete(key);
  firstPageCache.set(key, { ...page, mediaAccess: null });
  while (firstPageCache.size > 12) {
    const oldest = firstPageCache.keys().next().value as string | undefined;
    if (!oldest) break;
    firstPageCache.delete(oldest);
  }
}
