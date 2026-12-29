import type { CreatorDetail } from "../server/vault/index";
import type { ItemPage } from "./types";

type CachedPage = ItemPage & { cover?: Pick<CreatorDetail, "banner" | "bannerPosition"> };
export const firstPageCache = new Map<string, CachedPage>();

export function cacheFirstPage(key: string, page: CachedPage): void {
  firstPageCache.delete(key);
  firstPageCache.set(key, { ...page, mediaAccess: null });
  while (firstPageCache.size > 12) {
    const oldest = firstPageCache.keys().next().value as string | undefined;
    if (!oldest) break;
    firstPageCache.delete(oldest);
  }
}
