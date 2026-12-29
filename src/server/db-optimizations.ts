import type Database from "better-sqlite3";
import type { ItemQuery, ItemPage, ShapeCounts } from "./db.js";
import { PerformanceConfig } from "./performance-config.js";


interface CachedQuery {
  result: ItemPage;
  expiresAt: number;
  revision: string;
}

interface CachedShapeCounts {
  counts: ShapeCounts;
  expiresAt: number;
  revision: string;
}

type ShapeCountOptions = Pick<
  ItemQuery,
  "color" | "colorAccuracy" | "folder" | "grayscale" | "imagesOnly" | "includeSubfolders" | "query" | "search" | "trash"
>;

export class LRUCache<K, V> {
  private cache = new Map<K, V>();

  constructor(private readonly maxSize: number) {}

  get(key: K): V | undefined {
    const value = this.cache.get(key);
    if (value === undefined) return undefined;

    // LRU: 将访问的项移到末尾
    this.cache.delete(key);
    this.cache.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    // 如果已存在，先删除（会移到末尾）
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }

    this.cache.set(key, value);

    if (this.cache.size > this.maxSize) {
      const oldestKey = this.cache.keys().next().value as K | undefined;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
  }

  delete(key: K): boolean {
    return this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

export class QueryCacheManager {
  private readonly queryCache: LRUCache<string, CachedQuery>;
  private readonly shapeCountCache: LRUCache<string, CachedShapeCounts>;

  constructor() {
    this.queryCache = new LRUCache(PerformanceConfig.queryCache.maxSize);
    this.shapeCountCache = new LRUCache(PerformanceConfig.shapeCountCache.maxSize);
  }

  getQuery(options: ItemQuery, revision: string): ItemPage | null {
    if (!PerformanceConfig.queryCache.enabled) return null;

    // 只缓存首页结果
    if (options.cursor) return null;
    if (options.limit > PerformanceConfig.queryCache.maxItemsPerCache) return null;

    const key = this.makeQueryKey(options);
    const cached = this.queryCache.get(key);

    if (!cached) {
      this.queryMisses++;
      return null;
    }
    if (cached.expiresAt < Date.now()) {
      this.queryCache.delete(key);
      this.queryMisses++;
      return null;
    }
    if (cached.revision !== revision) {
      this.queryCache.delete(key);
      this.queryMisses++;
      return null;
    }

    this.queryHits++;
    return cached.result;
  }

  setQuery(options: ItemQuery, result: ItemPage, revision: string): void {
    if (!PerformanceConfig.queryCache.enabled) return;
    if (options.cursor) return;
    if (options.limit > PerformanceConfig.queryCache.maxItemsPerCache) return;

    const key = this.makeQueryKey(options);
    this.queryCache.set(key, {
      result,
      expiresAt: Date.now() + PerformanceConfig.queryCache.ttlMs,
      revision,
    });
  }

  getShapeCounts(options: ShapeCountOptions, revision: string): ShapeCounts | null {
    const key = this.makeShapeCountKey(options);
    const cached = this.shapeCountCache.get(key);

    if (!cached) {
      this.shapeCountMisses++;
      return null;
    }
    if (cached.expiresAt < Date.now()) {
      this.shapeCountCache.delete(key);
      this.shapeCountMisses++;
      return null;
    }
    if (cached.revision !== revision) {
      this.shapeCountCache.delete(key);
      this.shapeCountMisses++;
      return null;
    }

    this.shapeCountHits++;
    return cached.counts;
  }

  setShapeCounts(options: ShapeCountOptions, counts: ShapeCounts, revision: string): void {
    const key = this.makeShapeCountKey(options);
    this.shapeCountCache.set(key, {
      counts,
      expiresAt: Date.now() + PerformanceConfig.shapeCountCache.ttlMs,
      revision,
    });
  }

  invalidateAll(): void {
    this.queryCache.clear();
    this.shapeCountCache.clear();
    this.invalidationCount++;
  }

  getStats() {
    return {
      queryCache: {
        size: this.queryCache.size,
        maxSize: PerformanceConfig.queryCache.maxSize,
        hitRate: this.queryHitRate,
        hits: this.queryHits,
        misses: this.queryMisses,
      },
      shapeCountCache: {
        size: this.shapeCountCache.size,
        maxSize: PerformanceConfig.shapeCountCache.maxSize,
        hitRate: this.shapeCountHitRate,
        hits: this.shapeCountHits,
        misses: this.shapeCountMisses,
      },
      invalidations: this.invalidationCount,
    };
  }

  private queryHits = 0;
  private queryMisses = 0;
  private shapeCountHits = 0;
  private shapeCountMisses = 0;
  private invalidationCount = 0;

  private get queryHitRate(): number {
    const total = this.queryHits + this.queryMisses;
    return total > 0 ? this.queryHits / total : 0;
  }

  private get shapeCountHitRate(): number {
    const total = this.shapeCountHits + this.shapeCountMisses;
    return total > 0 ? this.shapeCountHits / total : 0;
  }

  private makeQueryKey(options: ItemQuery): string {
    return JSON.stringify({
      limit: options.limit,
      query: options.query,
      search: options.search,
      folder: options.folder,
      sharedItemId: options.sharedItemId,
      sort: options.sort,
      order: options.order,
      imagesOnly: options.imagesOnly,
      includeSubfolders: options.includeSubfolders,
      randomSeed: options.randomSeed,
      shapes: options.shapes,
      customShapeWidth: options.customShapeWidth,
      customShapeHeight: options.customShapeHeight,
      color: options.color,
      colorAccuracy: options.colorAccuracy,
      grayscale: options.grayscale,
      trash: options.trash,
    });
  }

  private makeShapeCountKey(options: ShapeCountOptions): string {
    return JSON.stringify(options);
  }
}

export function optimizeDatabaseConnection(db: Database.Database): void {
  // 忙碌超时必须在任何可能获取锁的操作之前设置。
  db.pragma(`busy_timeout = ${PerformanceConfig.database.busyTimeout}`);

  // 只在数据库尚未启用 WAL 时切换，避免每个连接启动时争抢写锁。
  const journalMode = String(db.pragma("journal_mode", { simple: true })).toLowerCase();
  if (journalMode !== "wal") db.pragma("journal_mode = WAL");

  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");

  db.pragma(`wal_autocheckpoint = ${PerformanceConfig.database.walCheckpoint}`);

  db.pragma(`cache_size = ${PerformanceConfig.database.cacheSize}`);
  db.pragma("temp_store = MEMORY");

  db.pragma(`mmap_size = ${PerformanceConfig.database.mmapSize}`);

  try {
    db.pragma("optimize");
  } catch {
    // 忽略优化错误，可能是数据库正忙
  }
}

export class IndexHintBuilder {
  static selectIndexForQuery(options: {
    hasFolder: boolean;
    includeSubfolders: boolean;
    sort: "newest" | "oldest" | "btime" | "name" | "size" | "rating" | "ext" | "random";
    hasSearchFilters: boolean;
    trash?: boolean;
  }): string {
    const { hasFolder, includeSubfolders, sort, hasSearchFilters, trash } = options;

    // 回收站查询通常只占极少比例，交给优化器选择 idx_items_deleted
    if (trash) {
      return "items i";
    }

    if (sort === "random" && !hasFolder) {
      return "items i INDEXED BY idx_items_random";
    }

    if (hasFolder && includeSubfolders) {
      const scopeIndex = sort === "random"
        ? "idx_scope_folder_random"
        : "idx_scope_folder_modified";
      return `item_folder_scope scope INDEXED BY ${scopeIndex}`;
    }

    if (hasFolder && !includeSubfolders && sort === "random") {
      return "item_folders direct_folder INDEXED BY idx_item_folders_folder_random";
    }

    if (!hasFolder && !hasSearchFilters) {
      if (sort === "name") return "items i INDEXED BY idx_items_name";
      if (sort === "newest" || sort === "oldest") return "items i INDEXED BY idx_items_modified";
      return "items i";
    }

    return "items i";
  }
}
