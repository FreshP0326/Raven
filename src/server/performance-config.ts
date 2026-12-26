import { getHeapStatistics } from "node:v8";
import { cpus } from "node:os";

/**
 * 性能优化配置
 * 根据系统资源动态调整各项性能参数
 */

const CPU_COUNT = cpus().length;

export const PerformanceConfig = {
  // 数据库配置
  database: {
    cacheSize: -64000, // 64MB 缓存
    mmapSize: 268435456, // 256MB 内存映射
    walCheckpoint: 1000,
    busyTimeout: 5000,
  },

  // 索引器配置
  indexer: {
    // 元数据回填
    metadataBackfillBatchSize: 48,
    metadataBackfillConcurrency: Math.max(8, Math.min(16, Math.floor(CPU_COUNT * 0.5))),
    metadataBackfillPauseMs: 100,

    // 颜色索引
    colorIndexBatchSize: 96, // 从 128 减少到 96
    colorIndexConcurrency: Math.max(6, Math.min(12, Math.floor(CPU_COUNT * 0.4))),
    colorIndexPauseMs: 50, // 新增：批次间暂停

    // 文件系统扫描
    scanReadConcurrency: Math.max(32, Math.min(64, Math.floor(CPU_COUNT * 2))),
    scanWriteBatchSize: 500,
    scanBatchRefreshInterval: 2000,

    // 增量同步
    incrementalSyncBatchSize: (itemCount: number) => {
      if (itemCount < 100) return 100;
      if (itemCount < 5000) return 500;
      return 1000;
    },
  },

  // 媒体服务配置
  media: {
    // 转换并发（提升以加快缩略图生成）
    previewConcurrency: Math.max(4, Math.floor(CPU_COUNT * 0.5)),
    thumbnailConcurrency: Math.max(6, Math.floor(CPU_COUNT * 0.75)),

    // 缓存配置
    pathCacheTtlMs: 60_000, // 从 20s 提升到 60s
    pathCacheSize: 20_000,
    verifiedFileCacheTtlMs: 30_000,
    verifiedFileCacheSize: 10_000,

    // 重试配置
    cacheWriteRetryDelays: [50, 100, 250, 500, 1000], // 优化退避策略
    cacheWriteMaxRetries: 5,

    // 队列配置
    warmQueueSize: 48,
    warmConcurrency: Math.max(2, Math.floor(CPU_COUNT * 0.4)),
    thumbnailWarmConcurrency: 3,
  },

  // 查询缓存配置
  queryCache: {
    enabled: true,
    maxSize: 100, // 最多缓存 100 个查询结果
    ttlMs: 15_000, // 15 秒 TTL
    maxItemsPerCache: 120, // 仅缓存小结果集
  },

  // 搜索建议缓存
  suggestionCache: {
    enabled: true,
    maxSize: 200,
    ttlMs: 30_000,
  },

  // 形状计数缓存
  shapeCountCache: {
    maxSize: 500, // 从 100 提升到 500
    ttlMs: 60_000, // 从 30s 提升到 60s
  },

  // 内存监控
  memoryMonitor: {
    enabled: true,
    pressureThreshold: 0.85, // 85% 堆使用率
    checkIntervalMs: 5000,
  },

  // 批量操作配置
  batch: {
    folderScopeRebuild: 10_000,
    randomKeyUpdate: 1_000,
    itemUpsert: 500,
  },
};

/**
 * 内存监控器
 */
export class MemoryMonitor {
  private lastCheck = 0;
  private isPressured = false;

  constructor(
    private readonly threshold = PerformanceConfig.memoryMonitor.pressureThreshold,
    private readonly checkInterval = PerformanceConfig.memoryMonitor.checkIntervalMs,
  ) {}

  /**
   * 检查是否存在内存压力
   */
  isMemoryPressure(): boolean {
    const now = Date.now();
    if (now - this.lastCheck < this.checkInterval) {
      return this.isPressured;
    }

    this.lastCheck = now;
    const usage = process.memoryUsage();
    const heapUsed = usage.heapUsed;
    const heapTotal = getHeapStatistics().heap_size_limit;
    this.isPressured = heapUsed / heapTotal > this.threshold;

    return this.isPressured;
  }

  /**
   * 是否应该限流
   */
  shouldThrottle(): boolean {
    return this.isMemoryPressure();
  }

  /**
   * 获取内存使用情况
   */
  getMemoryUsage() {
    const usage = process.memoryUsage();
    return {
      heapUsedMB: Math.round(usage.heapUsed / 1024 / 1024),
      heapTotalMB: Math.round(usage.heapTotal / 1024 / 1024),
      rssMB: Math.round(usage.rss / 1024 / 1024),
      externalMB: Math.round(usage.external / 1024 / 1024),
      usagePercent: Math.round((usage.heapUsed / usage.heapTotal) * 100),
    };
  }
}

/**
 * 添加抖动的延迟函数
 */
export function delayWithJitter(baseDelayMs: number, jitterRatio = 0.3): Promise<void> {
  const jitter = Math.random() * jitterRatio * baseDelayMs;
  return new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitter));
}
