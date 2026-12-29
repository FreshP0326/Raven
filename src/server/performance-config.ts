import { getHeapStatistics } from "node:v8";
import { cpus } from "node:os";

/**
 * 性能优化配置
 * 根据系统资源动态调整各项性能参数
 */

const CPU_COUNT = cpus().length;

export const PerformanceConfig = {
  database: {
    cacheSize: -64000, // 64MB 缓存
    mmapSize: 268435456, // 256MB 内存映射
    walCheckpoint: 1000,
    busyTimeout: 5000,
  },

  indexer: {
    metadataBackfillBatchSize: 48,
    metadataBackfillConcurrency: Math.max(8, Math.min(16, Math.floor(CPU_COUNT * 0.5))),
    metadataBackfillPauseMs: 100,

    colorIndexBatchSize: 96, // 从 128 减少到 96
    colorIndexConcurrency: Math.max(6, Math.min(12, Math.floor(CPU_COUNT * 0.4))),
    colorIndexPauseMs: 50, // 新增：批次间暂停

    scanReadConcurrency: Math.max(32, Math.min(64, Math.floor(CPU_COUNT * 2))),
    scanWriteBatchSize: 500,
    scanBatchRefreshInterval: 2000,

    incrementalSyncBatchSize: (itemCount: number) => {
      if (itemCount < 100) return 100;
      if (itemCount < 5000) return 500;
      return 1000;
    },
  },

  media: {
    // 转换并发（提升以加快缩略图生成）
    previewConcurrency: Math.max(4, Math.floor(CPU_COUNT * 0.5)),
    thumbnailConcurrency: Math.max(6, Math.floor(CPU_COUNT * 0.75)),

    pathCacheTtlMs: 60_000, // 从 20s 提升到 60s
    pathCacheSize: 20_000,
    verifiedFileCacheTtlMs: 30_000,
    verifiedFileCacheSize: 10_000,

    cacheWriteRetryDelays: [50, 100, 250, 500, 1000], // 优化退避策略
    cacheWriteMaxRetries: 5,

    warmQueueSize: 48,
    warmConcurrency: Math.max(2, Math.floor(CPU_COUNT * 0.4)),
    thumbnailWarmConcurrency: 3,
  },

  queryCache: {
    enabled: true,
    maxSize: 100, // 最多缓存 100 个查询结果
    ttlMs: 15_000, // 15 秒 TTL
    maxItemsPerCache: 120, // 仅缓存小结果集
  },

  suggestionCache: {
    enabled: true,
    maxSize: 200,
    ttlMs: 30_000,
  },

  shapeCountCache: {
    maxSize: 500, // 从 100 提升到 500
    ttlMs: 60_000, // 从 30s 提升到 60s
  },

  memoryMonitor: {
    enabled: true,
    pressureThreshold: 0.85, // 85% 堆使用率
    checkIntervalMs: 5000,
  },

  batch: {
    folderScopeRebuild: 10_000,
    randomKeyUpdate: 1_000,
    itemUpsert: 500,
  },
};

export class MemoryMonitor {
  private lastCheck = 0;
  private isPressured = false;

  constructor(
    private readonly threshold = PerformanceConfig.memoryMonitor.pressureThreshold,
    private readonly checkInterval = PerformanceConfig.memoryMonitor.checkIntervalMs,
  ) {}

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

export function delayWithJitter(baseDelayMs: number, jitterRatio = 0.3): Promise<void> {
  const jitter = Math.random() * jitterRatio * baseDelayMs;
  return new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitter));
}
