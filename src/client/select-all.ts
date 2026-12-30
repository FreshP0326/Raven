export const SELECT_ALL_MAX_ITEMS = 2_000;
export const SELECT_ALL_PAGE_SIZE = 200;
export const SELECT_ALL_MAX_PAGES = 10;

export interface CollectSelectAllOptions<T extends { id: string }> {
  initialItems: readonly T[];
  initialCursor: string | null;
  fetchPage: (cursor: string, limit: number) => Promise<{ items: T[]; nextCursor: string | null }>;
  signal?: AbortSignal;
  maxItems?: number;
  pageSize?: number;
  maxPages?: number;
}

export interface CollectSelectAllResult<T extends { id: string }> {
  items: T[];
  selectedIds: string[];
  nextCursor: string | null;
  truncated: boolean;
  aborted: boolean;
}

export async function collectSelectAllItems<T extends { id: string }>(
  options: CollectSelectAllOptions<T>,
): Promise<CollectSelectAllResult<T>> {
  const maxItems = options.maxItems ?? SELECT_ALL_MAX_ITEMS;
  const pageSize = options.pageSize ?? SELECT_ALL_PAGE_SIZE;
  const maxPages = options.maxPages ?? SELECT_ALL_MAX_PAGES;
  const byId = new Map<string, T>();
  for (const item of options.initialItems) {
    byId.set(item.id, item);
  }

  let next = options.initialCursor;
  let pages = 0;
  let truncated = false;

  while (next && !options.signal?.aborted) {
    if (byId.size >= maxItems || pages >= maxPages) {
      truncated = true;
      break;
    }
    const limit = Math.min(pageSize, Math.max(1, maxItems - byId.size));
    const page = await options.fetchPage(next, limit);
    if (options.signal?.aborted) break;
    if (page.nextCursor === next) throw new Error("列表已变化，请刷新后重试");
    pages += 1;
    for (const item of page.items) {
      byId.set(item.id, item);
    }
    next = page.nextCursor;
    if (next && (byId.size >= maxItems || pages >= maxPages)) {
      truncated = true;
      break;
    }
  }

  const items = [...byId.values()];
  return {
    items,
    selectedIds: items.map((item) => item.id),
    nextCursor: next,
    truncated,
    aborted: Boolean(options.signal?.aborted),
  };
}
