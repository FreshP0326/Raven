export interface RateBucketConfig {
  baseRps: number;
  minRps: number;
  burst: number;
  maxConcurrent: number;
}

interface BucketState {
  config: RateBucketConfig;
  effectiveRps: number;
  tokens: number;
  lastRefillAt: number;
  active: number;
  cooldownUntil: number;
  successStreak: number;
  waiters: Array<{ cap: number; grant: () => void; cancel: () => void }>;
  timer: NodeJS.Timeout | null;
}

const DEFAULT_API_BUCKET: RateBucketConfig = { baseRps: 1, minRps: 0.2, burst: 2, maxConcurrent: 1 };
const DEFAULT_CDN_BUCKET: RateBucketConfig = { baseRps: 24, minRps: 1, burst: 20, maxConcurrent: 20 };

const PRESET_BUCKETS: Record<string, RateBucketConfig> = {
  "danbooru-api": { baseRps: 8, minRps: 0.5, burst: 10, maxConcurrent: 6 },
  "gelbooru-api": { baseRps: 5, minRps: 0.5, burst: 6, maxConcurrent: 4 },
  "pixiv-api": { baseRps: 2, minRps: 0.25, burst: 3, maxConcurrent: 3 },
  "danbooru-cdn": { baseRps: 30, minRps: 1, burst: 24, maxConcurrent: 24 },
  "gelbooru-cdn": { baseRps: 30, minRps: 1, burst: 24, maxConcurrent: 24 },
  "pixiv-cdn": { baseRps: 24, minRps: 1, burst: 20, maxConcurrent: 20 },
  "gallery-api:public.api.bsky.app": { baseRps: 5, minRps: 0.5, burst: 5, maxConcurrent: 4 },
  "gallery-api:plc.directory": { baseRps: 5, minRps: 0.5, burst: 5, maxConcurrent: 4 },
  "gallery-api:api.bilibili.com": { baseRps: 2, minRps: 0.25, burst: 3, maxConcurrent: 2 },
  "gallery-api:api.vxtwitter.com": { baseRps: 4, minRps: 0.5, burst: 4, maxConcurrent: 3 },
  "gallery-api:unavatar.io": { baseRps: 2, minRps: 0.25, burst: 2, maxConcurrent: 2 },
  "gallery-api:api.fanbox.cc": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:misskey.io": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:misskey.design": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:misskey.art": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:nijimiss.moe": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:api.tumblr.com": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:pawoo.net": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:baraag.net": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:mastodon.social": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:mastodon.art": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:mstdn.jp": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
  "gallery-api:fedibird.com": { baseRps: 3, minRps: 0.5, burst: 3, maxConcurrent: 2 },
};

const MIN_RETRY_AFTER_MS = 2_000;
const MAX_RETRY_AFTER_MS = 2_147_483_647; // Largest safe Node timer delay.
const RECOVERY_STREAK = 5;
const RECOVERY_FACTOR = 1.25;

export function bucketForUrl(url: URL, kind: "api" | "cdn"): string {
  const host = url.hostname.toLowerCase();
  if (host === "danbooru.donmai.us") return "danbooru-api";
  if (host.endsWith(".donmai.us")) return "danbooru-cdn";
  if (host === "gelbooru.com") return "gelbooru-api";
  if (host.endsWith(".gelbooru.com")) return "gelbooru-cdn";
  if (
    host === "www.pixiv.net" ||
    host === "pixiv.net" ||
    host === "app-api.pixiv.net" ||
    host === "oauth.secure.pixiv.net"
  ) {
    return "pixiv-api";
  }
  if (host.endsWith(".pximg.net")) return "pixiv-cdn";
  return `${kind === "api" ? "gallery-api" : "gallery-cdn"}:${host}`;
}

export function parseRetryAfterMs(header: string | null | undefined, status: number, now = Date.now()): number {
  const fallback = status === 429 ? 15_000 : 3_000;
  if (!header) return fallback;
  const trimmed = header.trim();
  if (!trimmed) return fallback;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, ms));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, dateMs - now));
  }
  return fallback;
}

function configForBucket(bucketId: string): RateBucketConfig {
  const preset = PRESET_BUCKETS[bucketId];
  if (preset) return preset;
  if (bucketId.startsWith("gallery-cdn:")) return DEFAULT_CDN_BUCKET;
  return DEFAULT_API_BUCKET;
}

export class SyncRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly overrides: Partial<Record<string, Partial<RateBucketConfig>>>;

  constructor(overrides: Partial<Record<string, Partial<RateBucketConfig>>> = {}) {
    this.overrides = overrides;
  }

  private getState(bucketId: string): BucketState {
    let state = this.buckets.get(bucketId);
    if (!state) {
      const base = configForBucket(bucketId);
      const override = this.overrides[bucketId];
      const config: RateBucketConfig = override ? { ...base, ...override } : base;
      state = {
        config,
        effectiveRps: config.baseRps,
        tokens: config.burst,
        lastRefillAt: Date.now(),
        active: 0,
        cooldownUntil: 0,
        successStreak: 0,
        waiters: [],
        timer: null,
      };
      this.buckets.set(bucketId, state);
    }
    return state;
  }

  private refill(state: BucketState, now: number): void {
    if (now < state.cooldownUntil) return;
    const effectiveStart = Math.max(state.lastRefillAt, state.cooldownUntil);
    if (now <= effectiveStart) return;
    const elapsedSec = (now - effectiveStart) / 1000;
    state.lastRefillAt = now;
    state.tokens = Math.min(state.config.burst, state.tokens + elapsedSec * state.effectiveRps);
  }

  // Reserve capacity before resolving a waiter. A lower per-request cap must
  // not block other eligible requests sharing this bucket.
  private scheduleWake(state: BucketState): void {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    while (state.waiters.length) {
      const index = state.waiters.findIndex(waiter => state.active < waiter.cap);
      if (index < 0) return;
      const now = Date.now();
      this.refill(state, now);
      const delay = now < state.cooldownUntil ? state.cooldownUntil - now
        : Math.ceil((1 - state.tokens) * 1000 / state.effectiveRps);
      if (delay > 0) {
        state.timer = setTimeout(() => this.scheduleWake(state), delay);
        state.timer.unref?.();
        return;
      }
      state.tokens -= 1;
      state.active += 1;
      state.waiters.splice(index, 1)[0].grant();
    }
  }

  async acquire(bucketId: string, signal?: AbortSignal, concurrencyCap?: number): Promise<() => void> {
    signal?.throwIfAborted();
    const state = this.getState(bucketId);
    return new Promise((resolve, reject) => {
      const cancel = () => {
        signal?.removeEventListener("abort", cancel);
        const index = state.waiters.indexOf(waiter);
        if (index >= 0) state.waiters.splice(index, 1);
        reject(signal?.reason ?? new Error("请求已取消"));
        this.scheduleWake(state);
      };
      const waiter = {
        cap: Math.min(state.config.maxConcurrent, concurrencyCap ?? Infinity),
        cancel,
        grant: () => {
          signal?.removeEventListener("abort", cancel);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            state.active -= 1;
            this.scheduleWake(state);
          });
        },
      };
      state.waiters.push(waiter);
      signal?.addEventListener("abort", cancel, { once: true });
      this.scheduleWake(state);
    });
  }

  reportSuccess(bucketId: string): void {
    const state = this.getState(bucketId);
    state.successStreak += 1;
    if (state.successStreak >= RECOVERY_STREAK && state.effectiveRps < state.config.baseRps) {
      state.effectiveRps = Math.min(state.config.baseRps, state.effectiveRps * RECOVERY_FACTOR);
      state.successStreak = 0;
    }
  }

  reportRateLimit(bucketId: string, status: number, retryAfterHeader?: string | null): number {
    const state = this.getState(bucketId);
    const now = Date.now();
    const waitMs = parseRetryAfterMs(retryAfterHeader, status, now);
    state.effectiveRps = Math.max(state.config.minRps, state.effectiveRps * 0.5);
    state.cooldownUntil = Math.max(state.cooldownUntil, now + waitMs);
    // Allow a single probe token immediately after cooldown instead of refilling a full burst.
    state.tokens = 1;
    state.lastRefillAt = state.cooldownUntil;
    state.successStreak = 0;
    this.scheduleWake(state);
    return waitMs;
  }

  getSnapshot(bucketId: string): { effectiveRps: number; active: number; cooldownUntil: number } {
    const state = this.getState(bucketId);
    return {
      effectiveRps: state.effectiveRps,
      active: state.active,
      cooldownUntil: state.cooldownUntil,
    };
  }

  reset(): void {
    for (const state of this.buckets.values()) {
      if (state.timer) clearTimeout(state.timer);
      const waiters = state.waiters.splice(0, state.waiters.length);
      for (const waiter of waiters) waiter.cancel();
    }
    this.buckets.clear();
  }
}

export const syncRateLimiter = new SyncRateLimiter();
