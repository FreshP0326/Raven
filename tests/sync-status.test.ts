import { describe, expect, it } from "vitest";
import type { CreatorActivity, SyncBarProgress } from "../src/server/vault/index.js";
import type { IndexStatus } from "../src/client/types.js";
import {
  deriveIndexSyncActivity,
  deriveStatusBarModel,
  describeCreatorSyncPhase,
  formatLastSyncTime,
  shortPostId,
} from "../src/client/sync-status.js";

function makeIndex(overrides: Partial<IndexStatus> = {}): IndexStatus {
  return {
    phase: "ready",
    indexed: 100,
    expected: 100,
    message: "",
    lastSyncAt: Date.now(),
    eagleConnected: true,
    source: {
      state: "online",
      profileId: "p1",
      filesystemAvailable: true,
      eagleApiAvailable: false,
      apiAccelerationActive: false,
      pathSource: "viewer",
      lastSuccessfulReadAt: Date.now(),
      error: null,
    },
    operation: "idle",
    operationStartedAt: null,
    processed: 0,
    total: 0,
    itemsPerSecond: 0,
    palette: { state: "ready", processed: 0, total: 0, itemsPerSecond: 0, lastUpdatedAt: null, error: null },
    metadata: { state: "ready", processed: 0, total: 0, itemsPerSecond: 0, lastUpdatedAt: null, error: null },
    verification: { state: "idle", checked: 0, total: 0, missingFiles: 0, damagedThumbnails: 0, itemsPerSecond: 0, startedAt: null, lastRunAt: null, error: null },
    reconciliation: { state: "idle", scannedDirectories: 0, databaseItems: 0, restoredItems: 0, importedItems: 0, deletedItems: 0, invalidMetadata: 0, startedAt: null, lastRunAt: null, error: null },
    recovery: { state: "idle", attempts: 0, retryAt: null, lastError: null },
    ...overrides,
  };
}

function makeSync(overrides: Partial<SyncBarProgress> = {}): SyncBarProgress {
  return {
    id: "c1",
    name: "Artist A",
    position: 1,
    count: 1,
    running: true,
    paused: false,
    failed: false,
    phase: "download",
    discovered: 0,
    provider: "pixiv",
    downloading: ["12345"],
    total: 10,
    processed: 4,
    added: 3,
    upgraded: 0,
    failedCount: 0,
    ...overrides,
  };
}

function makeActivity(overrides: Partial<CreatorActivity> = {}): CreatorActivity {
  return {
    updated: 1000,
    pending: 0,
    completed: 0,
    failed: 0,
    reviews: 0,
    active: false,
    queuedSync: 0,
    failedTotal: 0,
    ...overrides,
  };
}

describe("sync-status helpers", () => {
  it("shortens long post ids cleanly", () => {
    expect(shortPostId("12345")).toBe("#12345");
    expect(shortPostId("123456789012345678901")).toBe("#123456789012…");
  });

  it("formats last sync timestamps for idle overview", () => {
    const now = new Date(2026, 11, 22, 19, 30, 0).getTime();
    expect(formatLastSyncTime(null, now)).toBe("尚无记录");
    expect(formatLastSyncTime(0, now)).toBe("尚无记录");
    expect(formatLastSyncTime(now - 30_000, now)).toBe("刚刚");
    expect(formatLastSyncTime(new Date(2026, 11, 22, 8, 5, 0).getTime(), now)).toBe("今天 08:05");
    expect(formatLastSyncTime(new Date(2026, 11, 20, 21, 9, 0).getTime(), now)).toBe("12-20 21:09");
  });

  it("derives library index sync, maintenance and error states", () => {
    expect(deriveIndexSyncActivity(null)).toBeNull();
    expect(deriveIndexSyncActivity(makeIndex())).toBeNull();

    expect(deriveIndexSyncActivity(makeIndex({ phase: "error", message: "读取失败" }))).toMatchObject({
      tone: "failed",
      label: "索引异常",
      detail: "读取失败",
      indeterminate: false,
    });

    expect(deriveIndexSyncActivity(makeIndex({ phase: "scanning", indexed: 25, expected: 100, itemsPerSecond: 12 }))).toMatchObject({
      tone: "running",
      label: "索引同步",
      percent: 25,
      processed: 25,
      total: 100,
      indeterminate: false,
    });

    expect(deriveIndexSyncActivity(makeIndex({ phase: "discovering", indexed: 10, expected: 0 }))).toMatchObject({
      tone: "running",
      indeterminate: true,
    });

    expect(deriveIndexSyncActivity(makeIndex({
      verification: { state: "running", checked: 30, total: 60, missingFiles: 0, damagedThumbnails: 0, itemsPerSecond: 5, startedAt: 1, lastRunAt: null, error: null },
    }))).toMatchObject({
      kind: "verification",
      label: "图库校验",
      percent: 50,
    });

    expect(deriveIndexSyncActivity(makeIndex({
      reconciliation: { state: "running", scannedDirectories: 1200, databaseItems: 0, restoredItems: 0, importedItems: 0, deletedItems: 0, invalidMetadata: 0, startedAt: 1, lastRunAt: null, error: null },
    }))).toMatchObject({
      kind: "reconciliation",
      label: "索引对账",
      indeterminate: true,
    });

    expect(deriveIndexSyncActivity(makeIndex({
      palette: { state: "building", processed: 4, total: 10, itemsPerSecond: 2, lastUpdatedAt: null, error: null },
    }))).toMatchObject({
      kind: "palette",
      label: "调色板索引",
      percent: 40,
    });

    expect(deriveIndexSyncActivity(makeIndex({
      metadata: { state: "building", processed: 7, total: 10, itemsPerSecond: 3, lastUpdatedAt: null, error: null },
    }))).toMatchObject({
      kind: "metadata",
      label: "元数据索引",
      percent: 70,
    });

    expect(deriveIndexSyncActivity(makeIndex({
      operation: "backup",
      processed: 0,
      total: 0,
      message: "正在备份",
    }))).toMatchObject({
      kind: "operation",
      label: "数据库备份",
      indeterminate: true,
      detail: "正在备份",
    });
  });

  it("describes creator sync phases accurately", () => {
    expect(describeCreatorSyncPhase(makeSync({ paused: true }))).toMatchObject({ short: "已暂停", icon: "pause" });
    expect(describeCreatorSyncPhase(makeSync({ failed: true, lastFailure: "网络超时" }))).toMatchObject({
      short: "失败",
      full: "网络超时",
      icon: "error",
    });
    expect(describeCreatorSyncPhase(makeSync({ total: undefined, discovered: 14 }))).toMatchObject({
      short: "扫描中",
      icon: "scan",
    });
    expect(describeCreatorSyncPhase(makeSync({ phase: "index" }))).toMatchObject({ short: "核对原图", icon: "scan" });
    expect(describeCreatorSyncPhase(makeSync({ downloading: ["1", "2", "3"] }))).toEqual({
      short: "下载中",
      full: "正在下载 #1、#2 等 3 项",
      icon: "download",
    });
    expect(describeCreatorSyncPhase(makeSync({ downloading: [], phase: "save" }))).toMatchObject({
      short: "入库中",
      icon: "save",
    });
    expect(describeCreatorSyncPhase(makeSync({ downloading: [], phase: "download" }))).toMatchObject({
      short: "核对中",
      icon: "scan",
    });
  });

  it("prioritizes running creator sync, counts concurrent tasks, and handles batch mode", () => {
    const model = deriveStatusBarModel({
      activity: makeActivity({
        active: true,
        sync: makeSync({ position: 2, count: 5, processed: 3, total: 10 }),
        conversion: { running: 1, queued: 2, done: 1, total: 4, hasTotal: true, failed: 0, currentTitle: "a.png" },
      }),
      index: makeIndex({ phase: "scanning", indexed: 50, expected: 100 }),
      canBrowseCreators: true,
      justFinished: false,
    });
    expect(model).toMatchObject({
      tone: "running",
      label: "同步第 2/5 位画师",
      subject: "Artist A",
      percent: 30,
      indeterminate: false,
      metric: "30% · 3/10",
      phaseShort: "下载中",
      extraCount: 2,
      quickAction: "pause",
      hasPopover: true,
      hasLiveWork: true,
    });
  });

  it("handles scanning, conversion, queued, paused, failed, justFinished and idle states", () => {
    expect(deriveStatusBarModel({
      activity: makeActivity({ active: true, sync: makeSync({ total: undefined, discovered: 18 }) }),
      index: makeIndex(),
      canBrowseCreators: true,
      justFinished: false,
    })).toMatchObject({
      tone: "running",
      indeterminate: true,
      metric: "已发现 18 张",
      phaseShort: "扫描中",
    });

    expect(deriveStatusBarModel({
      activity: makeActivity({
        conversion: { running: 2, queued: 3, done: 5, total: 10, hasTotal: true, failed: 0 },
      }),
      index: makeIndex(),
      canBrowseCreators: true,
      justFinished: false,
    })).toMatchObject({
      tone: "running",
      label: "图片转换",
      percent: 50,
      indeterminate: false,
      metric: "50% · 5/10",
    });

    expect(deriveStatusBarModel({
      activity: makeActivity({
        conversion: { running: 1, queued: 2, done: 0, total: 3, hasTotal: false, failed: 0 },
      }),
      index: makeIndex(),
      canBrowseCreators: true,
      justFinished: false,
    })).toMatchObject({
      tone: "running",
      label: "图片转换",
      indeterminate: true,
      metric: "剩余 3 项",
    });

    expect(deriveStatusBarModel({
      activity: makeActivity({ queuedSync: 4 }),
      index: makeIndex(),
      canBrowseCreators: true,
      justFinished: false,
    })).toMatchObject({
      tone: "queued",
      label: "同步排队中",
      indeterminate: true,
      metric: "4 位画师",
    });

    expect(deriveStatusBarModel({
      activity: makeActivity({ sync: makeSync({ running: false, paused: true, processed: 6, total: 12 }) }),
      index: makeIndex(),
      canBrowseCreators: true,
      justFinished: false,
    })).toMatchObject({
      tone: "paused",
      label: "同步已暂停",
      quickAction: "resume",
      metric: "6/12",
      hasLiveWork: false,
    });

    expect(deriveStatusBarModel({
      activity: makeActivity({ sync: makeSync({ running: false, failed: true, failedCount: 2 }) }),
      index: makeIndex(),
      canBrowseCreators: true,
      justFinished: false,
    })).toMatchObject({
      tone: "failed",
      label: "同步失败",
      quickAction: "retry",
      metric: "失败 2 项",
      hasLiveWork: false,
    });

    expect(deriveStatusBarModel({
      activity: makeActivity(),
      index: makeIndex(),
      canBrowseCreators: true,
      justFinished: true,
    })).toMatchObject({
      tone: "done",
      label: "同步已完成",
      hasPopover: false,
    });

    expect(deriveStatusBarModel({
      activity: makeActivity({ failedTotal: 3 }),
      index: makeIndex(),
      canBrowseCreators: true,
      justFinished: false,
    })).toMatchObject({
      tone: "idle",
      label: "同步空闲",
      failedBadgeCount: 3,
      hasPopover: false,
    });

    expect(deriveStatusBarModel({
      activity: null,
      index: makeIndex({ expected: 250, indexed: 250 }),
      canBrowseCreators: false,
      justFinished: false,
    })).toMatchObject({
      tone: "idle",
      label: "索引已就绪",
      metric: "100%",
      failedBadgeCount: 0,
      hasPopover: false,
    });
  });
});
