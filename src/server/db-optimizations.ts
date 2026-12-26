import type Database from "better-sqlite3";
import type { ItemQuery, ItemPage, ShapeCounts } from "./db.js";
import { PerformanceConfig } from "./performance-config.js";

/**
 * 数据库性能优化扩展
 * 提供缓存、批量操作和查询优化
 */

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

/**
 * LRU 缓存实现
 */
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

    // 超过大小限制，删除最旧的项（第一个）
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

/**
 * 查询缓存管理器
 */
export class QueryCacheManager {
  private readonly queryCache: LRUCache<string, CachedQuery>;
  private readonly shapeCountCache: LRUCache<string, CachedShapeCounts>;

  constructor() {
    this.queryCache = new LRUCache(PerformanceConfig.queryCache.maxSize);
    this.shapeCountCache = new LRUCache(PerformanceConfig.shapeCountCache.maxSize);
  }

  /**
   * 获取缓存的查询结果
   */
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

  /**
   * 缓存查询结果
   */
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

  /**
   * 获取缓存的形状计数
   */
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

  /**
   * 缓存形状计数
   */
  setShapeCounts(options: ShapeCountOptions, counts: ShapeCounts, revision: string): void {
    const key = this.makeShapeCountKey(options);
    this.shapeCountCache.set(key, {
      counts,
      expiresAt: Date.now() + PerformanceConfig.shapeCountCache.ttlMs,
      revision,
    });
  }

  /**
   * 清除所有缓存
   */
  invalidateAll(): void {
    this.queryCache.clear();
    this.shapeCountCache.clear();
    this.invalidationCount++;
  }

  /**
   * 获取缓存统计
   */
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

/**
 * 数据库性能优化配置
 */
export function optimizeDatabaseConnection(db: Database.Database): void {
  // 忙碌超时必须在任何可能获取锁的操作之前设置。
  db.pragma(`busy_timeout = ${PerformanceConfig.database.busyTimeout}`);

  // 只在数据库尚未启用 WAL 时切换，避免每个连接启动时争抢写锁。
  const journalMode = String(db.pragma("journal_mode", { simple: true })).toLowerCase();
  if (journalMode !== "wal") db.pragma("journal_mode = WAL");

  // 基础优化
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");

  // WAL 优化
  db.pragma(`wal_autocheckpoint = ${PerformanceConfig.database.walCheckpoint}`);

  // 缓存优化
  db.pragma(`cache_size = ${PerformanceConfig.database.cacheSize}`);
  db.pragma("temp_store = MEMORY");

  // 内存映射
  db.pragma(`mmap_size = ${PerformanceConfig.database.mmapSize}`);

  // 查询优化
  try {
    db.pragma("optimize");
  } catch {
    // 忽略优化错误，可能是数据库正忙
  }
}

/**
 * 索引提示助手
 */
export class IndexHintBuilder {
  /**
   * 为查询选择最佳索引
   */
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

    // 随机排序且无文件夹过滤
    if (sort === "random" && !hasFolder) {
      return "items i INDEXED BY idx_items_random";
    }

    // 有文件夹且包含子文件夹
    if (hasFolder && includeSubfolders) {
      const scopeIndex = sort === "random"
        ? "idx_scope_folder_random"
        : "idx_scope_folder_modified";
      return `item_folder_scope scope INDEXED BY ${scopeIndex}`;
    }

    // 直接文件夹成员
    if (hasFolder && !includeSubfolders && sort === "random") {
      return "item_folders direct_folder INDEXED BY idx_item_folders_folder_random";
    }

    // 无文件夹且无搜索过滤
    if (!hasFolder && !hasSearchFilters) {
      if (sort === "name") return "items i INDEXED BY idx_items_name";
      if (sort === "newest" || sort === "oldest") return "items i INDEXED BY idx_items_modified";
      return "items i";
    }

    // 默认：让查询优化器选择
    return "items i";
  }
}
