import { access, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { POPCOUNT16, type AnchorScan } from "./similarity-anchor.js";
import { loadSharp } from "./lib/lazy-sharp.js";
import { classifyMediaType } from "./media-types.js";
import type { SimilarityArtistFolder, SimilarityCachedPhash, SimilaritySourceItem } from "./types.js";

export { similarityFromBits } from "./similarity-anchor.js";

export type SimilarityCleanupMode = "manual" | "automatic";
export interface SimilarityCleanupSettings {
  manualThreshold: number;
  automaticThreshold: number;
  mode: SimilarityCleanupMode;
}
export interface SimilarityProgress {
  status: "idle" | "scanning" | "completed" | "failed";
  runId: string | null;
  phase: "folders" | "hashing" | "grouping" | "automatic-cleanup" | null;
  completed: number;
  total: number;
  currentFolder: string | null;
  groups: number;
  candidateItems: number;
  resumeAvailable: boolean;
  resumeFolder: string | null;
  error: string | null;
  updatedAt: string;
}
export interface SimilarityItem {
  id: string;
  name: string;
  ext: string;
  size: number;
  width: number;
  height: number;
  modificationTime: number;
  rating: number;
  score: number;
}
export interface SimilarityGroup {
  id: string;
  folderId: string;
  folderName: string;
  threshold: number;
  representativeId: string;
  items: SimilarityItem[];
}
export interface SimilarityScanResult {
  runId: string;
  mode: SimilarityCleanupMode;
  threshold: number;
  folderId: string | null;
  folders: SimilarityArtistFolder[];
  groups: SimilarityGroup[];
  scannedItems: number;
  finishedAt: string;
}

type SimilarityCatalog = {
  getArtistFolders(folderId: string | null): SimilarityArtistFolder[] | Promise<SimilarityArtistFolder[]>;
  getSimilarityItems(folderId: string): SimilaritySourceItem[] | Promise<SimilaritySourceItem[]>;
  getCachedPhashes?(itemIds: readonly string[]): Map<string, SimilarityCachedPhash> | Promise<Map<string, SimilarityCachedPhash>>;
  saveCachedPhashes?(entries: readonly SimilarityCachedPhash[]): void | Promise<void>;
};

export interface SimilarityScanSource extends SimilarityCatalog {
  key?: string;
  scanAnchor?(id: string, threshold: number): AnchorScan | null | Promise<AnchorScan | null>;
  readThumbnail(item: SimilaritySourceItem): Promise<Buffer | null>;
  moveToTrash(itemIds: string[]): Promise<void>;
  release?(): void;
}

interface SimilarityCheckpoint {
  version: 2;
  sourceKey?: string;
  folderId?: string | null;
  runId: string;
  mode: SimilarityCleanupMode;
  threshold: number;
  folders: SimilarityArtistFolder[];
  nextFolderIndex: number;
  groups: SimilarityGroup[];
  scannedItems: number;
  updatedAt: string;
}

interface SimilarityScanOptions {
  resume?: boolean;
}

export interface PhashBits {
  hi: number;
  lo: number;
}

const DCT_SIZE = 32;
const DCT_LOW_FREQ = 8;
const DCT_COS = new Float64Array(DCT_LOW_FREQ * DCT_SIZE);
for (let k = 0; k < DCT_LOW_FREQ; k += 1) {
  for (let n = 0; n < DCT_SIZE; n += 1) {
    DCT_COS[k * DCT_SIZE + n] = Math.cos(((2 * n + 1) * k * Math.PI) / (2 * DCT_SIZE));
  }
}
const dctRowScratch = new Float64Array(DCT_SIZE * DCT_LOW_FREQ);
const dctCoeffScratch = new Float64Array(DCT_LOW_FREQ * DCT_LOW_FREQ);

const THUMBNAIL_IO_CONCURRENCY = 48;
const THUMBNAIL_DECODE_CONCURRENCY = Math.min(12, Math.max(4, availableParallelism()));
const LOW_TEXTURE_VARIANCE_THRESHOLD = 4;

function isArtistFolder(value: unknown): value is SimilarityArtistFolder {
  if (!value || typeof value !== "object") return false;
  const folder = value as Partial<SimilarityArtistFolder>;
  return typeof folder.id === "string" && typeof folder.name === "string" && typeof folder.path === "string";
}

function isSimilarityGroup(value: unknown): value is SimilarityGroup {
  if (!value || typeof value !== "object") return false;
  const group = value as Partial<SimilarityGroup>;
  return typeof group.id === "string" && typeof group.folderId === "string" && typeof group.folderName === "string" && typeof group.threshold === "number" && typeof group.representativeId === "string" && Array.isArray(group.items);
}

export const DEFAULT_SIMILARITY_SETTINGS: SimilarityCleanupSettings = {
  manualThreshold: 85,
  automaticThreshold: 92,
  mode: "manual",
};

export function normalizeSimilarityThreshold(value: unknown, fallback: number): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(100, Math.max(80, Math.round(numeric * 64) / 64));
}

export function normalizeSimilaritySettings(raw: unknown): SimilarityCleanupSettings {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  return {
    manualThreshold: normalizeSimilarityThreshold(value.manualThreshold, DEFAULT_SIMILARITY_SETTINGS.manualThreshold),
    automaticThreshold: normalizeSimilarityThreshold(value.automaticThreshold, DEFAULT_SIMILARITY_SETTINGS.automaticThreshold),
    mode: value.mode === "automatic" ? "automatic" : "manual",
  };
}

function grayVariance(gray: Uint8Array): number {
  let sum = 0;
  for (const value of gray) sum += value;
  const mean = sum / gray.length;
  let squaredError = 0;
  for (const value of gray) {
    const delta = value - mean;
    squaredError += delta * delta;
  }
  return squaredError / gray.length;
}

/** Gives low-variance images a stable exact-pixel signature instead of a flat DCT bit pattern. */
function computeLowTextureHash(gray: Uint8Array): PhashBits {
  let hi = 0x811c9dc5;
  let lo = (0x9e3779b9 ^ gray.length) >>> 0;
  for (let index = 0; index < gray.length; index += 1) {
    const value = gray[index];
    hi = Math.imul(hi ^ value, 16777619) >>> 0;
    lo = Math.imul(lo ^ ((value + index) & 0xff), 2246822519) >>> 0;
  }
  hi ^= hi >>> 16;
  hi = Math.imul(hi, 0x85ebca6b) >>> 0;
  hi ^= hi >>> 13;
  lo ^= lo >>> 16;
  lo = Math.imul(lo, 0xc2b2ae35) >>> 0;
  lo ^= lo >>> 13;
  return { hi: hi >>> 0, lo: lo >>> 0 };
}

/** Computes the DCT pHash for textured input and an exact fallback signature for low-texture input. */
export function computePhashBits(gray: Uint8Array): PhashBits {
  if (grayVariance(gray) <= LOW_TEXTURE_VARIANCE_THRESHOLD) return computeLowTextureHash(gray);

  for (let y = 0; y < DCT_SIZE; y += 1) {
    const rowOffset = y * DCT_SIZE;
    const dstOffset = y * DCT_LOW_FREQ;
    for (let u = 0; u < DCT_LOW_FREQ; u += 1) {
      const cosOffset = u * DCT_SIZE;
      let sum = 0;
      for (let x = 0; x < DCT_SIZE; x += 1) {
        sum += gray[rowOffset + x] * DCT_COS[cosOffset + x];
      }
      dctRowScratch[dstOffset + u] = sum;
    }
  }
  let total = 0;
  for (let v = 0; v < DCT_LOW_FREQ; v += 1) {
    const cosOffset = v * DCT_SIZE;
    const rowCoeffOffset = v * DCT_LOW_FREQ;
    for (let u = 0; u < DCT_LOW_FREQ; u += 1) {
      let sum = 0;
      for (let y = 0; y < DCT_SIZE; y += 1) {
        sum += dctRowScratch[y * DCT_LOW_FREQ + u] * DCT_COS[cosOffset + y];
      }
      const index = rowCoeffOffset + u;
      dctCoeffScratch[index] = sum;
      if (index > 0) total += sum;
    }
  }
  const mean = total / 63;
  let lo = 0;
  for (let index = 1; index <= 32; index += 1) {
    if (dctCoeffScratch[index] >= mean) lo |= 1 << (index - 1);
  }
  let hi = 0;
  for (let index = 33; index < 64; index += 1) {
    if (dctCoeffScratch[index] >= mean) hi |= 1 << (index - 33);
  }
  return { hi: hi >>> 0, lo: lo >>> 0 };
}

async function resolveFallbackThumbnailPath(libraryPath: string, itemId: string): Promise<string | null> {
  const itemDir = join(libraryPath, "images", `${itemId}.info`);
  try {
    const names = await readdir(itemDir);
    const thumbnail = names.find((name) => /_thumbnail\.(png|jpe?g|webp|avif)$/i.test(name));
    return thumbnail ? join(itemDir, thumbnail) : null;
  } catch {
    return null;
  }
}

export async function resolveSimilarityThumbnail(libraryPath: string, item: SimilaritySourceItem): Promise<string | null> {
  const indexed = item.thumbnailPath ? join(libraryPath, item.thumbnailPath.replaceAll("\\", "/")) : null;
  if (indexed) {
    try {
      await access(indexed);
      return indexed;
    } catch {
      // Fall through to directory scan when indexed path is stale.
    }
  }
  return resolveFallbackThumbnailPath(libraryPath, item.id);
}

/** Reads thumbnail bytes directly without a redundant existsSync/stat syscall on the hot path. */
export async function readSimilarityThumbnailBuffer(libraryPath: string, item: SimilaritySourceItem): Promise<Buffer | null> {
  if (item.thumbnailPath) {
    const indexed = join(libraryPath, item.thumbnailPath.replaceAll("\\", "/"));
    try {
      return await readFile(indexed);
    } catch {
      // Fall back to scanning the item directory if the indexed thumbnail path moved or is missing.
    }
  }
  const fallbackPath = await resolveFallbackThumbnailPath(libraryPath, item.id);
  if (!fallbackPath) return null;
  try {
    return await readFile(fallbackPath);
  } catch {
    return null;
  }
}

class ConcurrencySemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => { this.queue.push(resolve); });
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export interface SimilarityPair {
  leftId: string;
  rightId: string;
  score: number;
}

interface HashedItemEntry {
  item: SimilaritySourceItem;
  hi: number;
  lo: number;
}

interface ReusedPairs {
  unchanged: number;
  edges: [number, number][];
}

/** Entries before the unchanged boundary have already been compared with each other. */
export function findSimilarPairs(
  entries: readonly HashedItemEntry[],
  threshold: number,
  anchorId?: string,
  reuse?: ReusedPairs,
): { pairs: SimilarityPair[]; bestScores: Map<string, number> } {
  const count = entries.length;
  const pairs: SimilarityPair[] = [];
  const bestScores = new Map<string, number>();
  if (count < 2) return { pairs, bestScores };

  const hi = new Uint32Array(count);
  const lo = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) {
    hi[i] = entries[i].hi >>> 0;
    lo[i] = entries[i].lo >>> 0;
  }
  const maxDistance = Math.floor(64 * (1 - threshold / 100) + 1e-9);

  const recordPair = (leftIndex: number, rightIndex: number, distance: number): void => {
    const score = ((64 - distance) / 64) * 100;
    if (score < threshold) return;
    const leftId = entries[leftIndex].item.id;
    const rightId = entries[rightIndex].item.id;
    pairs.push({ leftId, rightId, score });
    const prevLeft = bestScores.get(leftId);
    if (prevLeft === undefined || score > prevLeft) bestScores.set(leftId, score);
    const prevRight = bestScores.get(rightId);
    if (prevRight === undefined || score > prevRight) bestScores.set(rightId, score);
  };

  const compare = (i: number, j: number) => {
    const xh = hi[i] ^ hi[j], xl = lo[i] ^ lo[j];
    recordPair(i, j, POPCOUNT16[xh & 65535] + POPCOUNT16[xh >>> 16] + POPCOUNT16[xl & 65535] + POPCOUNT16[xl >>> 16]);
  };
  if (anchorId) {
    const i = entries.findIndex(entry => entry.item.id === anchorId);
    if (i >= 0) {
      for (let j = 0; j < count; j++) if (i !== j) compare(i, j);
    }
    return { pairs, bestScores };
  }

  const unchanged = reuse?.unchanged ?? 0;
  for (const [i, j] of reuse?.edges ?? []) compare(i, j);
  if (unchanged === count) return { pairs, bestScores };

  // Five bands with one allowed error cover distances up to nine: a miss
  // in every band would require at least ten flipped bits. Use all 64 bits.
  const probeNeighbors = count >= 2048 && maxDistance >= 6 && maxDistance <= 9;
  // For tiny updates it costs less to compare directly than to rebuild all buckets.
  const directLimit = probeNeighbors ? 128 : 16;
  if (count >= 1024 && maxDistance <= 10 && count - unchanged > directLimit) {
    const widths = probeNeighbors ? [13, 13, 13, 13, 12]
      : maxDistance <= 5 ? [11, 11, 10, 11, 11, 10] : [6, 6, 6, 6, 6, 6, 6, 6, 6, 5, 5];
    // One-based linked lists avoid allocating thousands of empty buckets.
    const tables = widths.map(width => ({
      heads: new Int32Array(1 << width), next: new Int32Array(count),
    }));
    const seen = new Int32Array(count).fill(-1);
    for (let i = 0; i < count; i++) {
      const ahi = hi[i], alo = lo[i];
      let shift = 0;
      for (let band = 0; band < widths.length; band++) {
        const width = widths[band];
        const word = shift >= 32 ? ahi >>> (shift - 32)
          : shift + width <= 32 ? alo >>> shift : (alo >>> shift) | (ahi << (32 - shift));
        const { heads, next } = tables[band];
        const key = word & (heads.length - 1);
        shift += width;
        const probes = probeNeighbors ? width : 0;
        for (let bit = 0; i >= unchanged && bit <= probes; bit++) {
          const bucket = bit === 0 ? key : key ^ (1 << (bit - 1));
          for (let link = heads[bucket]; link; link = next[link - 1]) {
            const j = link - 1;
            if (seen[j] === i) continue;
            seen[j] = i;
            const xh = ahi ^ hi[j];
            const dh = POPCOUNT16[xh & 0xffff] + POPCOUNT16[xh >>> 16];
            if (dh > maxDistance) continue;
            const xl = alo ^ lo[j];
            const distance = dh + POPCOUNT16[xl & 0xffff] + POPCOUNT16[xl >>> 16];
            if (distance <= maxDistance) recordPair(j, i, distance);
          }
        }
        next[i] = heads[key];
        heads[key] = i + 1;
      }
    }
    return { pairs, bestScores };
  }

  for (let left = 0; left < count; left += 1) {
    const ahi = hi[left];
    const alo = lo[left];
    for (let right = Math.max(unchanged, left + 1); right < count; right += 1) {
      const xh = (ahi ^ hi[right]) >>> 0;
      const dh = POPCOUNT16[xh & 0xffff] + POPCOUNT16[xh >>> 16];
      if (dh > maxDistance) continue;
      const xl = (alo ^ lo[right]) >>> 0;
      const distance = dh + POPCOUNT16[xl & 0xffff] + POPCOUNT16[xl >>> 16];
      if (distance <= maxDistance) recordPair(left, right, distance);
    }
  }
  return { pairs, bestScores };
}

type PairSnapshot = {
  hashes: [string, number, number][];
  edges: [number, number][];
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Cache only expensive scans. A damaged or unavailable cache must never block cleanup.
async function matchFolder(path: string, sourceKey: string, folderId: string, hashes: HashedItemEntry[], threshold: number) {
  const distance = Math.floor(64 * (1 - threshold / 100) + 1e-9);
  if (hashes.length < 2048 || hashes.length > 250_000 || distance <= 5) return findSimilarPairs(hashes, threshold);
  const directory = path + ".pairs";
  const key = digest(JSON.stringify([1, sourceKey, folderId]));
  const file = join(directory, key + ".cache");
  // Thresholds with the same integer Hamming radius accept exactly the same pairs.
  const signature = (body: string) => digest(key + ":" + distance + ":" + body);
  let reuse: ReusedPairs | undefined;
  let entries = hashes;
  try {
    const raw = await readFile(file, "utf8");
    const body = raw.slice(64);
    if (raw.slice(0, 64) === signature(body)) {
      const previous: PairSnapshot = JSON.parse(body);
      const byId = new Map(previous.hashes.map(([id], index) => [id, index]));
      const positions = new Int32Array(previous.hashes.length).fill(-1);
      const stable: HashedItemEntry[] = [], changed: HashedItemEntry[] = [];
      for (const entry of hashes) {
        const index = byId.get(entry.item.id);
        if (index !== undefined && previous.hashes[index][1] === entry.hi && previous.hashes[index][2] === entry.lo) {
          positions[index] = stable.length;
          stable.push(entry);
        } else changed.push(entry);
      }
      const edges: [number, number][] = [];
      for (const [left, right] of previous.edges) {
        const i = positions[left], j = positions[right];
        if (i >= 0 && j >= 0) edges.push([i, j]);
      }
      reuse = { unchanged: stable.length, edges };
      entries = stable.concat(changed);
      if (!changed.length && stable.length === previous.hashes.length) return findSimilarPairs(entries, threshold, undefined, reuse);
    }
  } catch { /* Missing or unreadable snapshot. */ }

  const result = findSimilarPairs(entries, threshold, undefined, reuse);
  if (result.pairs.length <= 250_000) {
    const temporary = file + "." + process.pid + ".tmp";
    try {
      const positions = new Map(entries.map(({ item }, index) => [item.id, index]));
      const snapshot: PairSnapshot = {
        hashes: entries.map(({ item, hi, lo }) => [item.id, hi, lo]),
        edges: result.pairs.map(({ leftId, rightId }) => [positions.get(leftId)!, positions.get(rightId)!]),
      };
      const body = JSON.stringify(snapshot);
      await mkdir(directory, { recursive: true });
      await writeFile(temporary, signature(body) + body);
      await rename(temporary, file);
    } catch {
      await unlink(temporary).catch(() => {});
    }
  }
  return result;
}

function toSimilarityItem(item: SimilaritySourceItem, score: number): SimilarityItem {
  return {
    id: item.id,
    name: item.name,
    ext: item.ext,
    size: item.size,
    width: item.width,
    height: item.height,
    modificationTime: item.modificationTime,
    rating: item.rating,
    score,
  };
}

export function groupSimilarityItems(folder: SimilarityArtistFolder, items: SimilarityItem[], pairs: SimilarityPair[], threshold: number): SimilarityGroup[] {
  const ordered = [...items].sort((a, b) => (Number(b.rating > 0) - Number(a.rating > 0)) || (b.rating - a.rating) || (b.width * b.height - a.width * a.height) || (b.size - a.size) || (b.modificationTime - a.modificationTime) || a.id.localeCompare(b.id));
  const neighbors = new Map<string, Map<string, number>>();
  for (const item of ordered) neighbors.set(item.id, new Map());
  for (const { leftId, rightId, score } of pairs) {
    if (score < threshold) continue;
    neighbors.get(leftId)?.set(rightId, score);
    neighbors.get(rightId)?.set(leftId, score);
  }
  // Assign direct neighbors greedily. A second rank-ordered pass emits members
  // without sorting each adjacency list or allocating copies for discarded edges.
  const assigned = new Map<string, { representative: SimilarityItem; score: number }>();
  const groups: SimilarityGroup[] = [];
  const byId = new Map<string, SimilarityGroup>();
  for (const representative of ordered) {
    if (assigned.has(representative.id)) continue;
    assigned.set(representative.id, { representative, score: 100 });
    for (const [id, score] of neighbors.get(representative.id)!) {
      if (assigned.has(id) || !neighbors.has(id)) continue;
      assigned.set(id, { representative, score });
      if (!byId.has(representative.id)) {
        const group: SimilarityGroup = {
          id: `${folder.id}:${groups.length + 1}`, folderId: folder.id, folderName: folder.name,
          threshold, representativeId: representative.id, items: [],
        };
        byId.set(representative.id, group);
        groups.push(group);
      }
    }
  }
  for (const item of ordered) {
    const { representative, score } = assigned.get(item.id)!;
    byId.get(representative.id)?.items.push({ ...item, score });
  }
  return groups;
}

export class SimilarityCleanupService {
  private starting = false;
  private lastResultSourceKey: string | undefined;
  private settings: SimilarityCleanupSettings = DEFAULT_SIMILARITY_SETTINGS;
  private progress: SimilarityProgress = this.makeProgress();
  private activeRun: Promise<SimilarityScanResult> | null = null;
  private lastResult: SimilarityScanResult | null = null;
  private checkpoint: SimilarityCheckpoint | null = null;
  private checkpointLoaded = false;

  constructor(
    private readonly acquireSource: () => SimilarityScanSource | null,
    private readonly configPath: string,
    private readonly currentSourceKey?: () => string | null,
  ) {}

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.configPath, "utf8");
      this.settings = normalizeSimilaritySettings(JSON.parse(raw));
    } catch {
      this.settings = DEFAULT_SIMILARITY_SETTINGS;
    }
    this.checkpoint = await this.readCheckpoint();
    this.checkpointLoaded = true;
  }

  getSettings(): SimilarityCleanupSettings { return this.settings; }
  isRunning(): boolean { return this.starting || this.activeRun !== null; }
  getProgress(): SimilarityProgress {
    const checkpoint = this.checkpoint && this.checkpoint.nextFolderIndex < this.checkpoint.folders.length &&
      this.checkpoint.sourceKey === this.currentSourceKey?.() ? this.checkpoint : null;
    const progress = this.progress.status === "completed" && !this.getLastResult() ? this.makeProgress() : this.progress;
    if (progress.status === "idle" && checkpoint) {
      return {
        ...progress,
        runId: checkpoint.runId,
        completed: checkpoint.nextFolderIndex,
        total: checkpoint.folders.length,
        groups: checkpoint.groups.length,
        candidateItems: checkpoint.groups.reduce((sum, group) => sum + group.items.length, 0),
        resumeAvailable: true,
        resumeFolder: checkpoint.folders[checkpoint.nextFolderIndex].name,
        updatedAt: checkpoint.updatedAt,
      };
    }
    return { ...progress, resumeAvailable: checkpoint !== null, resumeFolder: checkpoint?.folders[checkpoint.nextFolderIndex]?.name ?? null };
  }
  getLastResult(): SimilarityScanResult | null {
    return this.lastResultSourceKey === this.currentSourceKey?.() ? this.lastResult : null;
  }

  removeMergedGroups(result: SimilarityScanResult, used: Set<string>): void {
    if (this.lastResult !== result || this.isRunning()) return;
    const groups = result.groups.filter(group => !group.items.some(item => used.has(item.id)));
    this.lastResult = groups.length ? { ...result, groups } : null;
    this.progress = { ...this.progress, groups: groups.length,
      candidateItems: groups.reduce((n, group) => n + group.items.length, 0) };
  }

  async saveSettings(raw: unknown): Promise<SimilarityCleanupSettings> {
    const next = normalizeSimilaritySettings({ ...this.settings, ...(raw && typeof raw === "object" ? raw : {}) });
    await mkdir(dirname(this.configPath), { recursive: true });
    const temporary = `${this.configPath}.tmp`;
    await writeFile(temporary, JSON.stringify(next, null, 2), "utf8");
    await rename(temporary, this.configPath);
    this.settings = next;
    return next;
  }

  async startScan(folderId: string | null, mode?: SimilarityCleanupMode, threshold?: number, options: SimilarityScanOptions = {}): Promise<{ started: boolean; runId: string | null; message: string }> {
    if (this.starting || this.activeRun) return { started: false, runId: this.activeRun ? this.progress.runId : null, message: "已有相似度检查正在运行" };
    if (!this.checkpointLoaded) return { started: false, runId: null, message: "相似度清理状态尚未加载" };
    const source = this.acquireSource();
    if (!source) return { started: false, runId: null, message: "素材库未挂载，无法进行相似度检查" };
    this.starting = true;
    try {
      const existingCheckpoint = options.resume && this.checkpoint?.sourceKey === source.key ? this.checkpoint : null;
      const scope = folderId ?? existingCheckpoint?.folderId ?? null;
      const allFolders = await source.getArtistFolders(scope);
      const folders = scope ? allFolders.filter((folder) => folder.id === scope) : allFolders;
      if (scope && folders.length === 0) return { started: false, runId: null, message: "文件夹不存在" };
      const selectedMode = options.resume && existingCheckpoint ? existingCheckpoint.mode : (mode ?? this.settings.mode);
      const selectedThreshold = options.resume && existingCheckpoint ? existingCheckpoint.threshold : (threshold ?? (selectedMode === "automatic" ? this.settings.automaticThreshold : this.settings.manualThreshold));
      const normalizedThreshold = normalizeSimilarityThreshold(selectedThreshold, this.settings.manualThreshold);
      const checkpoint = options.resume ? this.matchingCheckpoint(existingCheckpoint, folders, selectedMode, normalizedThreshold) : null;
      if (options.resume && !checkpoint) return { started: false, runId: null, message: "没有可继续的相似度清理任务" };
      const runId = checkpoint?.runId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const startIndex = checkpoint?.nextFolderIndex ?? 0;
      const groups = checkpoint?.groups ?? [];
      const scannedItems = checkpoint?.scannedItems ?? 0;
      this.progress = { status: "scanning", runId, phase: "folders", completed: startIndex, total: folders.length, currentFolder: null, groups: groups.length, candidateItems: groups.reduce((sum, group) => sum + group.items.length, 0), resumeAvailable: true, resumeFolder: folders[startIndex]?.name ?? null, error: null, updatedAt: new Date().toISOString() };
      this.activeRun = this.run(source, scope, folders, selectedMode, normalizedThreshold, runId, startIndex, groups, scannedItems).finally(() => {
        source.release?.();
        this.activeRun = null;
      });
      // HTTP polls progress instead of awaiting the background promise.
      void this.activeRun.catch(() => {});
      return { started: true, runId, message: `已开始检查 ${folders.length} 个画师文件夹` };
    } finally {
      this.starting = false;
      if (!this.activeRun) source.release?.();
    }
  }

  async waitForRun(): Promise<SimilarityScanResult | null> { return this.activeRun ?? this.getLastResult(); }

  private async hashFolderItems(
    source: SimilarityScanSource,
    sourceItems: readonly SimilaritySourceItem[],
    decodeSemaphore: ConcurrencySemaphore,
  ): Promise<{ hashes: HashedItemEntry[]; scanned: number }> {
    const cached = await source.getCachedPhashes?.(sourceItems.map((item) => item.id));
    const slots = new Array<HashedItemEntry | null>(sourceItems.length).fill(null);
    const uncachedIndices: number[] = [];
    let scanned = 0;

    for (let index = 0; index < sourceItems.length; index += 1) {
      const item = sourceItems[index];
      const expectedThumb = item.thumbnailPath ?? "";
      const hit = cached?.get(item.id);
      if (hit && hit.modificationTime === item.modificationTime && hit.thumbnailPath === expectedThumb && hit.contentHash === item.contentHash) {
        slots[index] = { item, hi: hit.hashHi >>> 0, lo: hit.hashLo >>> 0 };
        scanned += 1;
      } else {
        uncachedIndices.push(index);
      }
    }

    const newCacheEntries: SimilarityCachedPhash[] = [];
    if (uncachedIndices.length > 0) {
      const workerCount = Math.min(THUMBNAIL_IO_CONCURRENCY, uncachedIndices.length);
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < uncachedIndices.length) {
          const queuePosition = cursor;
          cursor += 1;
          const slotIndex = uncachedIndices[queuePosition];
          const item = sourceItems[slotIndex];
          const buffer = await source.readThumbnail(item);
          if (!buffer) continue;
          scanned += 1;
          try {
            const gray = await decodeSemaphore.run(async () => {
              const sharp = await loadSharp();
              return sharp(buffer, { sequentialRead: true }).resize(32, 32, { fit: "fill" }).greyscale().raw().toBuffer();
            });
            const bits = computePhashBits(gray);
            slots[slotIndex] = { item, hi: bits.hi, lo: bits.lo };
            newCacheEntries.push({
              itemId: item.id,
              modificationTime: item.modificationTime,
              thumbnailPath: item.thumbnailPath ?? "",
              hashHi: bits.hi,
              hashLo: bits.lo,
              contentHash: item.contentHash,
            });
          } catch {
            /* Unsupported or corrupt media is skipped. */
          }
        }
      };
      const workers = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
      const failed = workers.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      if (newCacheEntries.length > 0) {
        await source.saveCachedPhashes?.(newCacheEntries);
      }
    }

    const hashes: HashedItemEntry[] = [];
    for (let index = 0; index < slots.length; index += 1) {
      const entry = slots[index];
      if (entry) hashes.push(entry);
    }
    return { hashes, scanned };
  }

  private async run(source: SimilarityScanSource, folderId: string | null, folders: SimilarityArtistFolder[], mode: SimilarityCleanupMode, threshold: number, runId: string, startIndex: number, groups: SimilarityGroup[], scannedItems: number): Promise<SimilarityScanResult> {
    const decodeSemaphore = new ConcurrencySemaphore(THUMBNAIL_DECODE_CONCURRENCY);
    let nextFolderIndex = startIndex;
    let lastSaved = startIndex;
    let savedAt = Date.now();
    const save = async () => {
      await this.writeCheckpoint({ version: 2, sourceKey: source.key, folderId, runId, mode, threshold,
        folders, nextFolderIndex, groups, scannedItems, updatedAt: new Date().toISOString() });
      lastSaved = nextFolderIndex;
      savedAt = Date.now();
    };
    try {
      await save();
      for (let folderIndex = startIndex; folderIndex < folders.length; folderIndex += 1) {
        const folder = folders[folderIndex];
        this.updateProgress({ phase: "hashing", completed: folderIndex, total: folders.length, currentFolder: folder.path });
        const anchor = folder.id.startsWith("item:") ? folder.id.slice(5) : undefined;
        const selection = anchor ? await source.scanAnchor?.(anchor, threshold) : null;
        const sourceItems = selection?.pending ?? (await source.getSimilarityItems(folder.id))
          .filter(item => !item.isDeleted && classifyMediaType(item.ext) === "image");
        const decoded = await this.hashFolderItems(source, sourceItems, decodeSemaphore);
        const hashes = selection ? selection.hits.concat(decoded.hashes) : decoded.hashes;
        const scanned = (selection?.scanned ?? 0) + decoded.scanned;
        const { pairs, bestScores } = anchor ? findSimilarPairs(hashes, threshold, anchor)
          : await matchFolder(this.configPath, source.key ?? "", folder.id, hashes, threshold);
        const candidates: SimilarityItem[] = [];
        for (const entry of hashes) {
          const best = bestScores.get(entry.item.id);
          if (best !== undefined) candidates.push(toSimilarityItem(entry.item, best));
        }
        this.updateProgress({ phase: "grouping", completed: folderIndex, total: folders.length, currentFolder: folder.path, candidateItems: candidates.length });
        const folderGroups = groupSimilarityItems(folder, candidates, pairs, threshold);
        if (mode === "automatic") {
          this.updateProgress({ phase: "automatic-cleanup", completed: folderIndex, total: folders.length, currentFolder: folder.path, groups: groups.length, candidateItems: groups.reduce((sum, group) => sum + group.items.length, 0) });
          const deleteIds = folderGroups.flatMap((group) => group.items.filter((item) => item.id !== group.representativeId && item.rating <= 0).map((item) => item.id));
          for (let offset = 0; offset < deleteIds.length; offset += 500) await source.moveToTrash(deleteIds.slice(offset, offset + 500));
        }
        groups.push(...folderGroups);
        scannedItems += scanned;
        nextFolderIndex = folderIndex + 1;
        this.updateProgress({ phase: mode === "automatic" ? "automatic-cleanup" : "grouping", completed: folderIndex + 1, total: folders.length, currentFolder: folder.path, groups: groups.length, candidateItems: groups.reduce((sum, group) => sum + group.items.length, 0) });
        if (nextFolderIndex === folders.length || nextFolderIndex - lastSaved >= 10 || Date.now() - savedAt >= 5000) {
          await save();
        }
      }
      await this.clearCheckpoint();
      const result = { runId, mode, threshold, folderId: folders.length === 1 ? folders[0].id : null, folders, groups, scannedItems, finishedAt: new Date().toISOString() };
      this.lastResultSourceKey = source.key;
      this.lastResult = result;
      this.progress = { ...this.progress, status: "completed", phase: null, completed: folders.length, total: folders.length, currentFolder: null, groups: groups.length, candidateItems: groups.reduce((sum, group) => sum + group.items.length, 0), updatedAt: result.finishedAt };
      return result;
    } catch (error) {
      await save().catch(() => {});
      this.progress = { ...this.progress, status: "failed", phase: null, error: error instanceof Error ? error.message : "相似度检查失败", updatedAt: new Date().toISOString() };
      throw error;
    }
  }

  private updateProgress(patch: Partial<SimilarityProgress>): void { this.progress = { ...this.progress, ...patch, updatedAt: new Date().toISOString() }; }
  private makeProgress(): SimilarityProgress { return { status: "idle", runId: null, phase: null, completed: 0, total: 0, currentFolder: null, groups: 0, candidateItems: 0, resumeAvailable: false, resumeFolder: null, error: null, updatedAt: new Date().toISOString() }; }

  private checkpointPath(): string { return `${this.configPath}.checkpoint.json`; }

  private async readCheckpoint(): Promise<SimilarityCheckpoint | null> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.checkpointPath(), "utf8"));
      if (!parsed || typeof parsed !== "object") return null;
      const value = parsed as Partial<SimilarityCheckpoint>;
      if (value.version !== 2 || (value.folderId != null && typeof value.folderId !== "string") || typeof value.runId !== "string" || (value.mode !== "manual" && value.mode !== "automatic") || typeof value.threshold !== "number" || !Number.isFinite(value.threshold) || !Array.isArray(value.folders) || !value.folders.every(isArtistFolder) || !Array.isArray(value.groups) || typeof value.nextFolderIndex !== "number" || !Number.isInteger(value.nextFolderIndex) || value.nextFolderIndex < 0 || value.nextFolderIndex > value.folders.length || typeof value.scannedItems !== "number" || !Number.isFinite(value.scannedItems)) return null;
      if (!value.groups.every(isSimilarityGroup)) return null;
      return value as SimilarityCheckpoint;
    } catch { return null; }
  }

  private async writeCheckpoint(checkpoint: SimilarityCheckpoint): Promise<void> {
    await mkdir(dirname(this.checkpointPath()), { recursive: true });
    const temporary = `${this.checkpointPath()}.tmp`;
    await writeFile(temporary, JSON.stringify(checkpoint), "utf8");
    await rename(temporary, this.checkpointPath());
    this.checkpoint = checkpoint;
  }

  private async clearCheckpoint(): Promise<void> {
    this.checkpoint = null;
    try { await unlink(this.checkpointPath()); } catch { /* Already absent. */ }
  }

  private matchingCheckpoint(checkpoint: SimilarityCheckpoint | null, folders: SimilarityArtistFolder[], mode: SimilarityCleanupMode, threshold: number): SimilarityCheckpoint | null {
    if (!checkpoint || checkpoint.mode !== mode || checkpoint.threshold !== threshold || checkpoint.nextFolderIndex >= checkpoint.folders.length || !Array.isArray(checkpoint.groups) || !checkpoint.groups.every(isSimilarityGroup)) return null;
    if (checkpoint.folders.length !== folders.length || checkpoint.folders.some((folder, index) => folder.id !== folders[index]?.id)) return null;
    return checkpoint;
  }
}
