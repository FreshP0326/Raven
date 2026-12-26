import { availableParallelism } from "node:os";
import sharp from "sharp";
import type { SimilarityCachedPhash, SimilaritySourceItem } from "./types.js";
import { computePhashBits } from "./similarity-cleanup.js";

const PHASH_DECODE_CONCURRENCY = Math.min(8, Math.max(4, availableParallelism() - 1));

export interface PhashPrecomputeSource {
  getPendingPhashItems(afterId: string | null, limit: number): SimilaritySourceItem[] | Promise<SimilaritySourceItem[] | { items: SimilaritySourceItem[]; nextCursor: string | null }>;
  readThumbnail(item: SimilaritySourceItem): Promise<Buffer | null>;
  saveCachedPhashes(entries: readonly SimilarityCachedPhash[]): void | Promise<void>;
  release?(): void;
}

/** Decode up to PHASH_DECODE_CONCURRENCY images at a time and commit once per idle batch. */
export class PhashPrecomputeService {
  private timer: NodeJS.Timeout | null = null;
  private activeRun: Promise<void> | null = null;
  private cursor: string | null = null;
  private retryAt = 0;

  constructor(
    private readonly acquireSource: () => PhashPrecomputeSource | null,
    private readonly isIdle: () => boolean,
    private readonly onError: (error: unknown) => void,
    private readonly intervalMs = 100,
    private readonly completedSweepDelayMs = 60_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.runOnce().catch(this.onError), this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.activeRun?.catch(() => {});
  }

  async runOnce(): Promise<void> {
    if (this.activeRun) return this.activeRun;
    if (Date.now() < this.retryAt || !this.isIdle()) return;
    const source = this.acquireSource();
    if (!source) return;
    this.activeRun = this.runItem(source).finally(() => {
      source.release?.();
      this.activeRun = null;
    });
    return this.activeRun;
  }

  private async runItem(source: PhashPrecomputeSource): Promise<void> {
    try {
      const page = await source.getPendingPhashItems(this.cursor, 64);
      const items = Array.isArray(page) ? page : page.items;
      if (items.length === 0) {
        this.cursor = Array.isArray(page) ? null : page.nextCursor;
        if (this.cursor === null) this.retryAt = Date.now() + this.completedSweepDelayMs;
        return;
      }
      const entries: SimilarityCachedPhash[] = [];
      let last = this.cursor;
      for (let start = 0; start < items.length && this.isIdle(); start += PHASH_DECODE_CONCURRENCY) {
        const slice = items.slice(start, start + PHASH_DECODE_CONCURRENCY);
        const batch = await Promise.allSettled(slice.map(async item => {
          const buffer = await source.readThumbnail(item);
          if (!buffer) return;
          const entry = {
            itemId: item.id, modificationTime: item.modificationTime,
            thumbnailPath: item.thumbnailPath ?? "", contentHash: item.contentHash,
          };
          try {
            const gray = await sharp(buffer, { sequentialRead: true })
              .resize(32, 32, { fit: "fill" }).greyscale().raw().toBuffer();
            const bits = computePhashBits(gray);
            return { ...entry, hashHi: bits.hi, hashLo: bits.lo };
          } catch (error) {
            this.onError(error);
            return { ...entry, failed: true, hashHi: 0, hashLo: 0 };
          }
        }));
        for (const result of batch) {
          if (result.status === "rejected") throw result.reason;
          if (result.value) entries.push(result.value);
        }
        last = slice[slice.length - 1].id;
      }
      if (entries.length) await source.saveCachedPhashes(entries);
      this.cursor = last;
      this.retryAt = 0;
    } catch (error) {
      this.retryAt = Date.now() + this.completedSweepDelayMs;
      throw error;
    }
  }
}
