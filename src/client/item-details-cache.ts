import type { ItemDetails } from "./types";

class ItemDetailsCache extends Map<string, ItemDetails> {
  override set(id: string, details: ItemDetails): this {
    this.delete(id);
    const oldest = this.keys().next();
    if (this.size >= 200 && !oldest.done) this.delete(oldest.value);
    return super.set(id, details);
  }
}

export const itemDetailsCache = new ItemDetailsCache();

export function clearItemDetailsCache(ids?: string[]): void {
  if (!ids) {
    itemDetailsCache.clear();
    return;
  }
  for (const id of ids) itemDetailsCache.delete(id);
}
