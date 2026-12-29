import {
  type CreatorSyncBatchEntry,
  type ImageVersion,
  type LiveSync,
  type PreparedSyncObject,
  type SyncPlan,
  type VaultApplicationService,
  type ZeroUpdateSyncItem,
  CreatorInputError,
  NoDownloadSite,
  imageVersion,
  sameImage,
  syncSummary,
  scanKey,
  type ScanState,
  type SyncSettings,
} from "./vault/index.js";
import { syncRateLimiter } from "./sync-rate-limiter.js";
import { parseCreatorHomepageUrl, sites, type Provider } from "./subscription.js";
import { checkRemoteBatch } from "./creator-lookup.js";
import { convertAsset } from "./creator-conversion.js";
import { readFormatMetadata } from "./format-metadata.js";
import { mkdir, mkdtemp, rm, unlink, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import {
  sourceFailureEvidence,
  classifyDownloadError,
  galleryTransport,
  getCachedDanbooruTagCount,
  inspectDownload,
  matchesRules,
  postKey,
  postUrl,
  type GalleryTransport,
  type Post,
  type Source,
  type ScanPages,
} from "./creator-gallery.js";

type SourceCheck = Parameters<VaultApplicationService["recordCreatorSources"]>[1][number];

const REMOTE_PROBE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PREFETCH_TTL_MS = 10 * 60_000;
const MAX_SYNC_WORKERS = 8;
const MAX_DOWNLOAD_CREATORS_PER_PROVIDER = 4;
const COMMIT_BATCH_MAX = 32;
const GALLERY_BATCH_CHUNK = 200;
const IN_MEMORY_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const THUMB_WRITE_CONCURRENCY = 8;
const DIRECT_FALLBACK_SHORT_CIRCUIT_THRESHOLD = 3;

type ActiveRun = {
  live: LiveSync;
  resumers: Set<() => void>;
  creatorId: string;
  provider: string | null;
  controller: AbortController;
  vault: VaultApplicationService;
  taskId?: number;
  batchId?: string | null;
};

function wakeRun(run: ActiveRun | undefined): void {
  if (!run) return;
  const fns = [...run.resumers];
  run.resumers.clear();
  for (const fn of fns) fn();
}

type DownloadOutcome =
  | { kind: "done"; postIndex: number; key: string }
  | { kind: "skip"; postIndex: number; key: string }
  | { kind: "fallbackGallery"; postIndex: number; post: Post }
  | { kind: "reuse"; postIndex: number; key: string; md5: string; aliases?: string[]; work?: { id: string; page: number } }
  | {
      kind: "ready";
      postIndex: number;
      key: string;
      md5: string;
      aliases?: string[];
      work?: { id: string; page: number };
      name: string;
      ext: string;
      width: number;
      height: number;
      sourceUrl: string;
      sourceDomain: string;
      tags: string[];
      filePath: string;
      image?: ImageVersion;
      precheckGen?: number;
      precomputedMatch?: { matchId: number; uid: string; version: string; upgrade: boolean } | null;
      prepared: PreparedSyncObject;
      cleanupDir?: string;
    }
  | { kind: "failed"; postIndex: number; post: Post; reason: unknown };

function prefetchKey(source: Source): string {
  return `${source.provider}\0${source.tag}\0${source.after ?? ""}\0${source.afterId ?? ""}`;
}

// Only sanitized transport categories may enter the task history.
// A gallery URL migrated to native X does not invalidate an unrelated site's saved downloads.
function migratedUnusedXSource(plan: SyncPlan, current: string) {
  if (plan.sources.some(site => site === "gallery" || site === "x") ||
      plan.posts.some(post => post.provider === "gallery" || post.provider === "x")) return false;
  try {
    const old: unknown = JSON.parse(plan.sourceVersion);
    const next: unknown = JSON.parse(current);
    if (!Array.isArray(old) || !Array.isArray(next) || !Array.isArray(old[3]) || !Array.isArray(next[3])) return false;
    const migrated = old[3].map((entry: unknown) => {
      if (!Array.isArray(entry) || entry.length !== 2 || entry[0] !== "gallery" || typeof entry[1] !== "string") return entry;
      const parsed = parseCreatorHomepageUrl(entry[1]);
      return parsed?.provider === "x" && parsed.tag === entry[1] ? ["x", parsed.tag] : entry;
    });
    if (JSON.stringify(migrated) === JSON.stringify(old[3])) return false;
    old[3] = migrated.map(entry => JSON.stringify(entry)).sort();
    next[3] = next[3].map((entry: unknown) => JSON.stringify(entry)).sort();
    return JSON.stringify(old) === JSON.stringify(next);
  } catch {
    return false;
  }
}

class SourceFailure extends CreatorInputError {
  constructor(readonly provider: Provider, reason: string, readonly shared: boolean, readonly temporary: boolean) {
    super(sites[provider] + " · " + reason);
  }
}

function sourceFailure(provider: Provider, error: unknown, prefix = "") {
  const {code,message} = classifyDownloadError(error);
  const raw = error instanceof Error ? error.message : "";
  const status = /HTTP (5[0-9]{2})/.exec(raw)?.[1];
  const reason = error instanceof CreatorInputError ? error.message :
    status ? "站点暂时不可用（HTTP " + status + "）" :
    /访问令牌失效|凭据已失效/.test(raw) ? "登录凭据已失效" :
    /网络连接超时|无法直连站点/.test(raw) ? "网络连接超时或被重置" :
    code === "unknown" ? "站点请求失败，未返回可识别的原因" : message;
  const shared = !!status || ["network-timeout","proxy-error","auth-failed","rate-limited","tool-missing"].includes(code)
    || /超时|限流|凭据已失效|代理连接失败|网络连接/.test(reason);
  const permanent = code==="auth-failed" || code==="tool-missing" || /凭据已失效|访问令牌失效/.test(reason);
  return new SourceFailure(provider, prefix + reason, shared, shared && !permanent);
}

type Recovery = {provider:Provider; limit:number; current:number; successes:number};

function recoveredRequest(recovery:Recovery) {
  if (++recovery.successes >= 5) {
    recovery.current = Math.min(recovery.limit,recovery.current+1);
    recovery.successes = 0;
  }
}

export class CreatorSync {
  private retryTimer?: NodeJS.Timeout;
  private readonly recovering = new Map<string,Recovery>();
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly scans = new Map<string, Promise<void>>();

  private readonly rechecking=new Set<string>();

  async recheckSource(vault:VaultApplicationService,input:Record<string,unknown>) {
    const {id,provider,tag}=input;
    if (typeof id!=="string" || typeof provider!=="string" || typeof tag!=="string")
      throw new CreatorInputError("请选择诊断来源");
    const source=await vault.pendingSource(id,provider,tag);
    const key=JSON.stringify([id,provider,tag]);
    if (!source || this.rechecking.has(key)) return {skipped:true};
    this.rechecking.add(key);
    try {
      if(this.closed || this.current()!==vault) throw new CreatorInputError("图库已切换");
      const settings={...await vault.creatorSettings(),retries:0};
      const signal=AbortSignal.timeout(60000);
      const start=Date.now();
      let result:SourceCheck["result"]={state:"ok"};
      try {
        await this.gallery.enumerate({...source,probeOnly:true},signal,settings);
      } catch(error) {
        result=signal.aborted ? {state:"temporary",reason:"请求超时"} :
          await sourceFailureEvidence(this.gallery,source,error,signal,settings);
      }
      if(this.closed || this.current()!==vault) throw new CreatorInputError("图库已切换");
      const checked=Date.now();
      await vault.recordCreatorSources(id,[{...source,checked,elapsed:checked-start,result}],true);
      return {state:result.state};
    } finally { this.rechecking.delete(key); }
  }

  private scanLockKey(provider: Provider, tag?: string): string {
    if (provider === "gallery" && tag) {
      try {
        return `gallery:${new URL(tag).hostname.toLowerCase()}`;
      } catch { /* fall back to provider key */ }
    }
    return provider;
  }

  private async serialScan<T>(lockKey: string, scan: () => Promise<T>) {
    const previous = this.scans.get(lockKey);
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    this.scans.set(lockKey, turn);
    try {
      await previous;
      return await scan();
    } finally {
      release();
      if (this.scans.get(lockKey) === turn) this.scans.delete(lockKey);
    }
  }
  private readonly activeTasks = new Map<number, { controller: AbortController; creatorId: string; batch?: string | null }>();
  private readonly conversions = new Map<number, AbortController>();
  private readonly prefetchedScans = new Map<string, { expiresAt: number; posts: Post[]; maxId?: string; postCount?: number }>();
  private readonly scheduledCreators = new Set<string>();
  private wakeDrain?: () => void;
  private draining = false;
  private pendingImport = false;
  private ticking = false;
  private closed = false;

  constructor(
    private readonly current: () => VaultApplicationService | null,
    private readonly gallery: GalleryTransport = galleryTransport,
  ) {}

  private primaryLive(vault: VaultApplicationService): LiveSync | undefined {
    for (const run of this.activeRuns.values()) {
      if (run.vault === vault && !run.controller.signal.aborted) return run.live;
    }
    return undefined;
  }

  private async convert(vault: VaultApplicationService, task: Parameters<typeof convertAsset>[1]) {
    const controller = new AbortController();
    this.conversions.set(task.id, controller);
    try {
      const detail = await convertAsset(vault, task, controller.signal);
      if (!this.closed && this.current() === vault) await vault.finishCreatorTask(task.id, "completed", detail);
    } catch (error) {
      if (!this.closed && this.current() === vault) {
        await vault.finishCreatorTask(
          task.id,
          "failed",
          error instanceof CreatorInputError ? error.message : "图片转换失败，可检查原件后重试",
        );
      }
    } finally {
      this.conversions.delete(task.id);
    }
  }

  private async runStaleProbes(vault: VaultApplicationService, creatorIds: readonly string[], signal?: AbortSignal) {
    if (this.gallery !== galleryTransport || !creatorIds.length) return;
    const unique = [...new Set(creatorIds)];
    const probes: Awaited<ReturnType<VaultApplicationService["creatorStaleProbes"]>> = [];
    for (let i = 0; i < unique.length; i += 100) {
      signal?.throwIfAborted();
      const slice = await vault.creatorStaleProbes(unique.slice(i, i + 100), REMOTE_PROBE_TTL_MS);
      probes.push(...slice);
    }
    if (!probes.length) return;
    for (let i = 0; i < probes.length; i += 50) {
      signal?.throwIfAborted();
      const chunk = probes.slice(i, i + 50);
      const results = await checkRemoteBatch(chunk, signal);
      if (this.closed || this.current() !== vault || vault.getHealth().lifecycleState !== "RUNNING") return;
      const entries = chunk.flatMap((probe) => {
        const findings = results.get(probe.id);
        return findings ? [{ probe, findings }] : [];
      });
      if (entries.length) await vault.saveCreatorProbesBatch(entries);
    }
  }

  private async prefetchProviderFeed(
    vault: VaultApplicationService,
    provider: Provider,
    currentCreatorId: string,
    currentTaskId: number,
    signal: AbortSignal,
    prefetched: Map<string, number>,
    consecutiveFailures: Map<string, number[]>,
  ) {
    if (!this.gallery.enumerateFeed) return;
    const tasks = await vault.peekQueuedSyncTasks(provider, 500);
    const taskByCreator = new Map<string, (typeof tasks)[number]>();
    const candidateIds: string[] = [];
    const seenIds = new Set<string>();
    const addCandidate = (id: string) => {
      if (seenIds.has(id)) return;
      seenIds.add(id);
      candidateIds.push(id);
    };
    addCandidate(currentCreatorId);
    for (const t of tasks) {
      taskByCreator.set(t.creatorId, t);
      addCandidate(t.creatorId);
    }

    const rawCandidates = await vault.readFeedPrefetchCandidates(provider, candidateIds);
    const candidates: Array<{
      creatorId: string;
      source: Source;
      canAutoComplete: boolean;
      task?: (typeof tasks)[number];
    }> = [];
    const seenKeys = new Set<string>();
    for (const item of rawCandidates) {
      signal.throwIfAborted();
      const k = prefetchKey(item.source);
      if (seenKeys.has(k) || (this.prefetchedScans.get(k)?.expiresAt ?? 0) > Date.now()) continue;
      seenKeys.add(k);
      const task = taskByCreator.get(item.creatorId);
      const canAutoComplete = Boolean(task && task.id !== currentTaskId && item.canAutoComplete);
      candidates.push({ creatorId: item.creatorId, source: item.source, canAutoComplete, task });
    }
    if (!candidates.length) return;

    const settings = await vault.creatorSettings();
    const started = new Date().toISOString();
    const startMs = Date.now();
    const entries = await this.serialScan(provider, () =>
      this.gallery.enumerateFeed!(provider, candidates.map((c) => c.source), signal, settings),
    ).catch(() => null);
    if (!entries) return;

    const checked = Date.now();
    const elapsed = Math.max(0, checked - startMs);
    const expiresAt = checked + PREFETCH_TTL_MS;
    const zeroItems: ZeroUpdateSyncItem[] = [];
    const completedBatches = new Set<string>();

    for (let i = 0; i < candidates.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const cand = candidates[i];
      prefetched.set(cand.creatorId, expiresAt);
      if (cand.canAutoComplete && cand.task && entry.posts.length === 0) {
        zeroItems.push({
          taskId: cand.task.id,
          creatorId: cand.creatorId,
          provider: cand.source.provider,
          tag: cand.source.tag,
          started,
          checked,
          elapsed,
          scheduled: cand.task.scheduled,
          ...(entry.maxId ? { maxId: entry.maxId } : {}),
          ...(entry.postCount !== undefined ? { postCount: entry.postCount } : {}),
        });
        if (cand.task.batch) completedBatches.add(cand.task.batch);
      } else {
        this.prefetchedScans.set(prefetchKey(cand.source), {
          expiresAt,
          posts: entry.posts,
          ...(entry.maxId ? { maxId: entry.maxId } : {}),
          ...(entry.postCount !== undefined ? { postCount: entry.postCount } : {}),
        });
      }
    }

    if (zeroItems.length > 0 && !this.closed && this.current() === vault && vault.getHealth().lifecycleState === "RUNNING") {
      await vault.completeZeroUpdateSyncBatch(zeroItems).catch(() => {});
      for (const batch of completedBatches) {
        consecutiveFailures.delete(batch + ":" + provider);
      }
    }
  }

  private async prefetchGelbooruBatch(vault: VaultApplicationService, creatorIds: readonly string[], signal?: AbortSignal) {
    if (!this.gallery.enumerateBatch || creatorIds.length < 2) return;
    const rawCandidates = await vault.readFeedPrefetchCandidates("gelbooru", creatorIds);
    const candidates: Source[] = [];
    const seenKeys = new Set<string>();
    for (const { source } of rawCandidates) {
      if (
        source.provider !== "gelbooru" ||
        source.tag.length === 0 ||
        /[\s~{}:]|^-/.test(source.tag) ||
        !(source.afterId || source.after)
      ) {
        continue;
      }
      const k = prefetchKey(source);
      if (seenKeys.has(k) || (this.prefetchedScans.get(k)?.expiresAt ?? 0) > Date.now()) continue;
      seenKeys.add(k);
      candidates.push(source);
    }
    if (candidates.length < 2) return;
    const abort = signal ?? AbortSignal.timeout(120_000);
    const results = await this.serialScan("gelbooru", () => this.gallery.enumerateBatch!(candidates, abort)).catch(() => null);
    if (!results) return;
    const expiresAt = Date.now() + PREFETCH_TTL_MS;
    for (let i = 0; i < candidates.length; i++) {
      const r = results[i];
      if (r?.status === "fulfilled") {
        this.prefetchedScans.set(prefetchKey(candidates[i]), { expiresAt, posts: r.value });
      }
    }
  }

  private async prefetchNext(vault: VaultApplicationService, provider: Provider, signal: AbortSignal) {
    const [id] = await vault.peekQueuedSyncCreators(provider, 1);
    if (!id || await vault.getCreatorSync(id)) return;
    const binding = await vault.creatorSyncBinding(id, false, { includeKnown: false });
    const source = binding.sources[0];
    if (!source || source.provider !== provider) return;
    const settings = await vault.creatorSettings();
    await this.serialScan(this.scanLockKey(provider, source.tag), () => this.scanSource(vault, id, binding, source, false,
      new Date().toISOString(), signal, settings));
  }

  // Lookahead and interactive preview share the same durable cursor. Check it
  // inside serialScan so a queued preview observes the last prefetched page.
  private async scanSource(
    vault: VaultApplicationService, creatorId: string,
    binding: Awaited<ReturnType<VaultApplicationService["creatorSyncBinding"]>>,
    source: Source, full: boolean, started: string, signal: AbortSignal, settings: SyncSettings,
    report?: (count: number) => void, waitIfPaused?: () => Promise<void>,
  ): Promise<ScanState & { postCount?: number }> {
    signal.throwIfAborted();
    const key = scanKey(source);
    const signature = JSON.stringify([binding.sourceVersion, binding.policy, full, Boolean(settings.includeVideos), source]);
    const saved = await vault.creatorScan(creatorId, key);
    const state: ScanState = saved?.signature === signature ? saved
      : { signature, started, page: 0, scanned: 0, complete: false };
    report?.(state.scanned);
    if (state.complete) {
      const cachedCount = !full && source.provider === "danbooru" && !/[\s:]/.test(source.tag)
        ? getCachedDanbooruTagCount(source.tag)
        : undefined;
      return cachedCount !== undefined ? { ...state, postCount: cachedCount } : state;
    }
    const accept = matchesRules(binding.rules);
    const bufferedPages: Array<{ page: number; posts: Post[] }> = [];
    let bufferedPostsCount = 0;
    const flushScanBuffer = async () => {
      if (!bufferedPages.length) return;
      const batch = bufferedPages.splice(0, bufferedPages.length);
      bufferedPostsCount = 0;
      await vault.appendCreatorScanBatch(creatorId, key, { ...state }, batch);
    };
    const pages: ScanPages = {
      page: state.page, cursor: state.cursor,
      async append(posts, next) {
        await waitIfPaused?.();
        signal.throwIfAborted();
        for (const { id } of posts) {
          if (/^\d+$/.test(id) && (!state.maxId || BigInt(id) > BigInt(state.maxId))) state.maxId = id;
        }
        state.page++;
        state.cursor = next;
        state.complete = !next;
        state.scanned += posts.length;
        pages.page = state.page;
        const accepted = posts.filter(accept);
        bufferedPages.push({ page: state.page, posts: accepted });
        bufferedPostsCount += accepted.length;
        if (!next || bufferedPages.length >= 5 || bufferedPostsCount >= 500) {
          await flushScanBuffer();
        }
        pages.cursor = next;
        report?.(state.scanned);
      },
    };
    const prefetched = state.page ? undefined : this.consumePrefetch(source);
    if (prefetched?.maxId && /^\d+$/.test(prefetched.maxId) &&
        (!state.maxId || BigInt(prefetched.maxId) > BigInt(state.maxId))) {
      state.maxId = prefetched.maxId;
    }
    const knownPixivIds = !full && !prefetched && source.provider === "pixiv" && !source.afterId
      ? await vault.readKnownPixivArtworkIds(creatorId, false).catch(() => undefined)
      : undefined;
    try {
      const tail = prefetched?.posts ?? await this.gallery.enumerate(source, signal, settings,
        count => report?.(state.scanned + count), pages, knownPixivIds ? { knownPixivIds } : undefined);
      // Non-paginated extractors return a list. Empty terminal API pages also land here.
      if (!state.complete) await pages.append(tail);
      await flushScanBuffer();
    } catch (error) {
      if (bufferedPages.length > 0 && !signal.aborted) {
        await flushScanBuffer().catch(() => {});
      }
      throw error;
    }
    const resolvedPostCount = prefetched?.postCount !== undefined
      ? prefetched.postCount
      : !full && source.provider === "danbooru" && !/[\s:]/.test(source.tag)
        ? getCachedDanbooruTagCount(source.tag)
        : undefined;
    return resolvedPostCount !== undefined ? { ...state, postCount: resolvedPostCount } : state;
  }

  private consumePrefetch(source: Source): { posts: Post[]; maxId?: string; postCount?: number } | undefined {
    const key = prefetchKey(source);
    const entry = this.prefetchedScans.get(key);
    if (!entry) return undefined;
    this.prefetchedScans.delete(key);
    if (entry.expiresAt < Date.now()) return undefined;
    return { posts: entry.posts, maxId: entry.maxId, postCount: entry.postCount };
  }

  async activity(vault: VaultApplicationService, since: number) {
    if (this.current() !== vault) throw new CreatorInputError("图库已切换");
    return vault.creatorActivity(since, this.primaryLive(vault));
  }

  async queue(vault: VaultApplicationService, input: Record<string, unknown>) {
    if (this.current() !== vault) throw new CreatorInputError("图库已切换");
    if (input.action === "tasks") {
      const live = this.primaryLive(vault);
      const result = await vault.creatorTasks(live);
      for (const task of result.tasks) {
        const active = this.activeRuns.get(task.target);
        if (task.state==="running" && task.batch && active?.provider) {
          task.recovery = this.recovering.get(task.batch+":"+active.provider);
        }
      }
      return { ...result, active: live?.creatorId };
    }
    if (input.action === "enqueue") {
      const result = await vault.enqueueCreatorTasks(input);
      this.kick();
      return result;
    }
    if ((input.action === "resume" || input.action === "cancel" || input.action === "pause") && input.batch !== undefined) {
      if (typeof input.batch !== "string" || !/^[a-f0-9-]{32,36}$/.test(input.batch) ||
          (input.provider !== undefined && (typeof input.provider !== "string" || !Object.hasOwn(sites,input.provider)))) {
        throw new CreatorInputError("无效的同步批次或来源");
      }
      const cancelled = await vault.changeSyncBatch(input.batch,input.action,input.provider);
      for (const id of cancelled) {
        const active = this.activeTasks.get(id);
        if (active) {
          active.controller.abort();
          wakeRun(this.activeRuns.get(active.creatorId));
        }
      }
      if (input.action === "resume") this.kick();
      return { ok: true };
    }
    if (input.action === "resume" && Array.isArray(input.conversions)) {
      await vault.retryCreatorConversions(input.conversions);
      this.kick();
      return { ok: true };
    }
    const { id, action } = input;
    if (id === undefined && (action === "pause" || action === "resume")) {
      const creatorId = String(input.creatorId ?? "");
      const active = this.activeRuns.get(creatorId);
      if (!active || active.vault !== vault || active.taskId !== undefined) {
        throw new CreatorInputError("同步状态已变化，请刷新");
      }
      active.live.paused = action === "pause";
      if (!active.live.paused) wakeRun(active);
      return { ok: true };
    }
    if (typeof id !== "number" || !Number.isSafeInteger(id) || (action !== "pause" && action !== "resume" && action !== "cancel")) {
      throw new CreatorInputError("无效的任务操作");
    }
    await vault.changeCreatorTask(id, action, input.wholeBatch === true);
    if (action !== "resume") {
      this.conversions.get(id)?.abort();
      const target = this.activeTasks.get(id);
      if (target) {
        target.controller.abort();
        wakeRun(this.activeRuns.get(target.creatorId));
        if (input.wholeBatch === true && target.batch) {
          for (const other of this.activeTasks.values()) {
            if (other.batch === target.batch) {
              other.controller.abort();
              wakeRun(this.activeRuns.get(other.creatorId));
            }
          }
        }
      }
    }
    if (action === "resume") this.kick();
    return { ok: true };
  }

  async importCandidates(vault: VaultApplicationService, entries: unknown) {
    const result = await vault.approveCandidates(entries);
    if (result.queued && this.current() === vault) {
      this.pendingImport = true;
      this.kick();
    }
    return result;
  }

  kick() {
    if (this.draining) {
      this.wakeDrain?.();
      return;
    }
    void this.drain().catch(() => {
      if (!this.closed && this.current()?.getHealth().lifecycleState === "RUNNING") {
        console.warn("创作者队列暂时不可用，将在下一次调度时重试");
      }
    });
  }

  async drain() {
    if (this.closed || this.draining || this.activeRuns.size > 0 || this.ticking) return;
    const vault = this.current();
    if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return;
    this.pendingImport = false;
    this.draining = true;
    try {
      // Keep recovering sources out of speculative probes until their first real request.
      if (this.gallery === galleryTransport) {
        const queuedSyncIds = await vault.peekQueuedSyncCreators(undefined, 500);
        if (queuedSyncIds.length > 0) {
          await this.runStaleProbes(vault, queuedSyncIds).catch(() => {});
        }
      }

      clearTimeout(this.retryTimer);
      let deadline = await vault.resumeDueSources(Date.now());
      const scheduleRetry = () => {
        clearTimeout(this.retryTimer);
        if (deadline === null || this.closed) return;
        this.retryTimer = setTimeout(() => {
          if (this.current() === vault) this.kick();
        }, Math.max(1, deadline-Date.now()));
        this.retryTimer.unref();
      };
      scheduleRetry();
      const consecutiveFailures = new Map<string,number[]>();
      const scanBusyProviders = new Set<string>();
      const downloadCreatorsByProvider = new Map<string, number>();
      const busyProviders = (): Set<string> => {
        const busy = new Set<string>(scanBusyProviders);
        for (const [p, count] of downloadCreatorsByProvider) {
          if (count >= MAX_DOWNLOAD_CREATORS_PER_PROVIDER) busy.add(p);
        }
        return busy;
      };
      const prefetched = new Map<string, number>();
      let activeWorkers = 0;
      let syncWorkersDone = false;
      const waiters = new Set<() => void>();
      const convertWaiters = new Set<() => void>();
      const wakeWorkers = () => {
        const fns = [...waiters];
        waiters.clear();
        for (const fn of fns) fn();
        const cns = [...convertWaiters];
        convertWaiters.clear();
        for (const fn of cns) fn();
      };
      this.wakeDrain = wakeWorkers;
      let takeLock = Promise.resolve();
      const acquireNextSyncTask = () => {
        const run = takeLock.then(async () => {
          await vault.yieldToCreatorBrowsing();
          if (this.closed || this.current() !== vault || vault.getHealth().lifecycleState !== "RUNNING") return null;
          if (deadline !== null && deadline <= Date.now()) {
            deadline = await vault.resumeDueSources(Date.now());
            scheduleRetry();
          }
          const task = await vault.takeCreatorTask(false, busyProviders());
          if (!task) return null;
          if (task.kind === "convert") return { task, provider: null };
          const provider = await vault.creatorEffectiveProvider(task.target).catch(() => null);
          if (provider) scanBusyProviders.add(provider);
          return { task, provider };
        });
        takeLock = run.then(() => undefined, () => undefined);
        return run;
      };

      const runConvertLoop = async (): Promise<void> => {
        const runningConversions = new Set<Promise<void>>();
        while (!this.closed && this.current() === vault && vault.getHealth().lifecycleState === "RUNNING") {
          await vault.yieldToCreatorBrowsing();
          if (this.closed || this.current() !== vault || vault.getHealth().lifecycleState !== "RUNNING") break;
          const conv = await vault.takeCreatorTask(true);
          if (conv) {
            const p = this.convert(vault, conv).finally(() => {
              runningConversions.delete(p);
              wakeWorkers();
            });
            runningConversions.add(p);
            continue;
          }
          if (!syncWorkersDone || activeWorkers > 0 || runningConversions.size > 0) {
            await new Promise<void>((resolve) => convertWaiters.add(resolve));
            continue;
          }
          break;
        }
        await Promise.allSettled([...runningConversions]);
      };

      const runWorker = async (): Promise<void> => {
        while (!this.closed && this.current() === vault && vault.getHealth().lifecycleState === "RUNNING") {
          const claimed = await acquireNextSyncTask();
          if (!claimed) {
            if (activeWorkers > 0) {
              await new Promise<void>((resolve) => waiters.add(resolve));
              continue;
            }
            wakeWorkers();
            return;
          }
          const { task, provider } = claimed;
          if (task.kind === "convert") {
            const convPromise = this.convert(vault, task);
            wakeWorkers();
            await convPromise;
            continue;
          }

          activeWorkers++;
          let holdsScan = Boolean(provider);
          let holdsDownload = false;
          const controller = new AbortController();
          const batchId = typeof task.options.batch === "string" ? task.options.batch : null;
          const scheduled = task.options.scheduled === true;
          const creatorId = task.target;
          const key = batchId && provider ? batchId + ":" + provider : null;
          const round = typeof task.options.probeRound==="number" ? task.options.probeRound : 0;
          if (round && key && provider) {
            const limit = (await vault.creatorSettings()).downloads;
            this.recovering.set(key,{provider,limit,current:1,successes:0});
          }
          const recovery = key ? this.recovering.get(key) : undefined;
          if (scheduled) this.scheduledCreators.add(creatorId);
          this.activeTasks.set(task.id, { controller, creatorId, batch: batchId });
          // Decouple healthy download phases from per-provider scan locks so distinct creators
          // share the CDN bucket while keeping enumerate() strictly serialized per provider.
          let lookahead: Promise<void> | undefined;
          const onDownload = (downloadSettings: SyncSettings) => {
            if (
              provider &&
              holdsScan &&
              !recovery &&
              downloadSettings.downloads >= 2 &&
              !(key && consecutiveFailures.get(key)?.length) &&
              (downloadCreatorsByProvider.get(provider) ?? 0) < MAX_DOWNLOAD_CREATORS_PER_PROVIDER
            ) {
              scanBusyProviders.delete(provider);
              holdsScan = false;
              downloadCreatorsByProvider.set(provider, (downloadCreatorsByProvider.get(provider) ?? 0) + 1);
              holdsDownload = true;
              wakeWorkers();
              return;
            }
            if (!provider || recovery || lookahead) return;
            lookahead = (async () => {
              if (provider === "gelbooru" && this.gallery.enumerateBatch && !this.gallery.enumerateFeed) {
                const ids = await vault.peekQueuedSyncCreators(provider, 30);
                if (ids.length && (prefetched.get(ids[0]) ?? 0) <= Date.now()) {
                  for (const id of ids) prefetched.set(id, Date.now() + PREFETCH_TTL_MS);
                  await this.prefetchGelbooruBatch(vault, ids, controller.signal);
                }
              }
              await this.prefetchNext(vault, provider, controller.signal);
            })().catch(() => {});
          };
          const context = { externalController: controller, provider, batchId, onDownload, recovery };
          try {
            if (!recovery && provider && !task.options.full && (prefetched.get(creatorId) ?? 0) <= Date.now()) {
              if (this.gallery.enumerateFeed) {
                await this.prefetchProviderFeed(vault, provider, creatorId, task.id, controller.signal, prefetched, consecutiveFailures)
                  .catch(() => {});
              } else if (provider === "gelbooru" && this.gallery.enumerateBatch) {
                const ids = [creatorId, ...await vault.peekQueuedSyncCreators("gelbooru", 29)];
                for (const id of ids) prefetched.set(id, Date.now() + PREFETCH_TTL_MS);
                await this.prefetchGelbooruBatch(vault, ids, controller.signal);
              }
            }
            const preview = await this.handle(
              vault, { action: "preview", creatorId, full: task.options.full === true }, scheduled, task.id, context,
            );
            controller.signal.throwIfAborted();
            if (preview.plan?.review) {
              if (key) consecutiveFailures.delete(key);
              if (scheduled) await vault.recordCreatorSchedule(creatorId,null);
              continue;
            }
            if (preview.plan?.taskId !== task.id) throw new CreatorInputError("请先处理已有的同步计划");
            const result = await this.handle(
              vault, { action: "start", creatorId, planId: preview.plan.id }, scheduled, task.id, context,
            );
            if (!result.completed) throw new CreatorInputError("同步未完成");
            if (key) consecutiveFailures.delete(key);
            const {failedSources, fallback} = result.completed;
            if (scheduled) await vault.recordCreatorSchedule(creatorId,
              failedSources.length && !fallback ? "部分来源失败 · " + failedSources.join("、") : null);
          } catch (error) {
            if (!this.closed && this.current() === vault && !controller.signal.aborted) {
              const skipped = error instanceof NoDownloadSite;
              const detail = error instanceof CreatorInputError ? error.message : "同步中断，请检查图库和服务日志";
              await vault.finishCreatorTask(task.id, skipped ? "completed" : "failed", detail);
              if (scheduled) await vault.recordCreatorSchedule(creatorId,skipped ? null : detail);
              if (key && batchId && provider && error instanceof SourceFailure && error.shared && error.provider===provider) {
                const ids = consecutiveFailures.get(key) ?? [];
                ids.push(task.id);
                consecutiveFailures.set(key,ids);
                if (ids.length >= 3 || recovery || !error.temporary) {
                  const after = Math.max(...["api","cdn"].map(kind =>
                    syncRateLimiter.getSnapshot(provider+"-"+kind).cooldownUntil));
                  const at = Math.max(after,Date.now()+Math.min(900_000,30_000 * 2 ** round));
                  const reason = ids.length>=3 ? detail.replace(" · "," · 连续 3 次失败 · ") : detail;
                  await vault.pauseSyncProvider(batchId,provider,reason,ids,
                    error.temporary ? {at,after,round:Math.min(5,round+1)} : undefined);
                  if (error.temporary) {
                    deadline = Math.min(deadline ?? at,at);
                    scheduleRetry();
                  }
                  consecutiveFailures.delete(key);
                  this.recovering.delete(key);
                }
              } else if (key) consecutiveFailures.delete(key);
            }
          } finally {
            if (key && recovery && recovery.current >= recovery.limit) this.recovering.delete(key);
            await lookahead;
            this.scheduledCreators.delete(creatorId);
            this.activeTasks.delete(task.id);
            if (provider) {
              if (holdsScan) scanBusyProviders.delete(provider);
              if (holdsDownload) {
                const next = (downloadCreatorsByProvider.get(provider) ?? 1) - 1;
                if (next <= 0) downloadCreatorsByProvider.delete(provider);
                else downloadCreatorsByProvider.set(provider, next);
              }
            }
            activeWorkers--;
            wakeWorkers();
          }
        }
      };

      const syncPool = Promise.all(Array.from({ length: MAX_SYNC_WORKERS }, () => runWorker())).finally(() => {
        syncWorkersDone = true;
        wakeWorkers();
      });
      await Promise.all([syncPool, runConvertLoop()]);
    } finally {
      this.wakeDrain = undefined;
      this.recovering.clear();
      this.prefetchedScans.clear();
      this.draining = false;
      if (this.pendingImport && this.current() === vault) this.kick();
    }
  }

  async tick(now = Date.now()) {
    if (this.activeRuns.size > 0 || this.closed || this.ticking || this.draining) return;
    const vault = this.current();
    if (!vault || vault.getHealth().lifecycleState !== "RUNNING") return;
    this.ticking = true;
    try {
      await vault.enqueueScheduledCreators(now);
    } finally {
      this.ticking = false;
    }
    if (this.current() === vault) await this.drain();
  }

  disable(id: string) {
    if (!this.scheduledCreators.delete(id)) return;
    this.activeTasks.forEach(task => { if (task.creatorId === id) task.controller.abort(); });
    const run = this.activeRuns.get(id);
    if (run) {
      run.controller.abort();
      wakeRun(run);
    }
  }

  close() {
    clearTimeout(this.retryTimer);
    this.closed = true;
    for (const controller of this.conversions.values()) controller.abort();
    for (const task of this.activeTasks.values()) task.controller.abort();
    this.stop();
  }

  stop() {
    for (const run of this.activeRuns.values()) {
      run.controller.abort();
      wakeRun(run);
    }
  }

  async handle(
    vault: VaultApplicationService,
    input: Record<string, unknown>,
    automatic = false,
    taskId?: number,
    internal?: { recovery?: Recovery; onDownload?: (settings: SyncSettings) => void; externalController?: AbortController; provider?: string | null; batchId?: string | null },
  ) {
    const { creatorId, action } = input;
    if (typeof creatorId !== "string" || !creatorId || vault !== this.current()) {
      throw new CreatorInputError("请重新选择创作者");
    }
    if (action === "cancel") {
      if (this.activeTasks.size > 0) throw new CreatorInputError("请在任务中心停止批量任务");
      const active = this.activeRuns.get(creatorId);
      if (active && active.vault === vault) {
        active.controller.abort();
        wakeRun(active);
      }
      return { stopped: true };
    }
    if (action === "status") {
      const { plan, task } = await vault.creatorSyncStatus(creatorId);
      const active = this.activeRuns.get(creatorId);
      return { running: active?.vault === vault, plan: plan && syncSummary(plan), task };
    }
    if (
      this.activeRuns.has(creatorId) ||
      (this.ticking && !automatic) ||
      (this.draining && taskId === undefined)
    ) {
      throw new CreatorInputError("另一项同步正在运行");
    }

    const controller = internal?.externalController ?? new AbortController();
    const signal = controller.signal;
    const live: LiveSync = {
      creatorId,
      phase: "scan",
      discovered: 0,
      downloading: [],
      failures: [],
      batch: internal?.batchId ?? undefined,
    };
    const activeRun: ActiveRun = {
      creatorId,
      provider: internal?.provider ?? null,
      controller,
      vault,
      live,
      resumers: new Set(),
      taskId,
      batchId: internal?.batchId ?? null,
    };
    this.activeRuns.set(creatorId, activeRun);

    const waitIfPaused = async () => {
      if (taskId) await vault.yieldToCreatorBrowsing(signal);
      while (live.paused && !signal.aborted) {
        await new Promise<void>((resolve) => {
          activeRun.resumers.add(resolve);
        });
      }
      check();
    };
    const vaultId = vault.getHealth().vaultId;
    const check = () => {
      if (signal.aborted) throw new CreatorInputError("同步已停止，已完成的进度会保留");
      if (!vaultId || vault !== this.current() || vault.getHealth().vaultId !== vaultId || vault.getHealth().lifecycleState !== "RUNNING") {
        throw new CreatorInputError("图库已切换，同步已停止");
      }
    };

    try {
      const saved = await vault.getCreatorSync(creatorId);
      check();
      if (automatic && !this.scheduledCreators.has(creatorId)) throw new CreatorInputError("定时任务已停用");
      if (saved?.taskId && taskId !== saved.taskId) throw new CreatorInputError("请在任务中心操作此计划");

      if (action === "preview") {
        if (saved) return { plan: syncSummary(saved) };
        const full = input.full === true;
        const started = new Date().toISOString();
        if (!internal?.recovery && (automatic || taskId) && this.gallery === galleryTransport) {
          const selfStale = await vault.creatorStaleProbes([creatorId], REMOTE_PROBE_TTL_MS);
          if (selfStale.length > 0) {
            const batchIds = taskId !== undefined
              ? [creatorId, ...await vault.peekQueuedSyncCreators(undefined, 99)]
              : [creatorId];
            await this.runStaleProbes(vault, batchIds, signal);
            check();
          }
        }
        const binding = await vault.creatorSyncBinding(creatorId, full, { includeKnown: false });
        let scanStarted = started;
        let scanned = 0;
        const sources: typeof binding.sources = [];
        const failed: typeof binding.sources = [];
        const checks:SourceCheck[]=[];
        const maxPostIds: Record<string, string> = {};
        const postCounts: Record<string, number> = {};
        let lastError: unknown;
        const settings = await vault.creatorSettings();
        const allowVideos = typeof binding.rules.includeVideos === "boolean" ? binding.rules.includeVideos : settings.includeVideos;
        settings.includeVideos = allowVideos;
        if (internal?.recovery) {
          settings.scans = 1;
          settings.retries = 0;
          settings.downloads = internal.recovery.current;
        }
        const concurrency = binding.policy.mode === "priority" ? 1 : Math.max(1, settings.scans);

        for (let i = 0; i < binding.sources.length; i += concurrency) {
          check();
          const group = binding.sources.slice(i, i + concurrency);
          live.provider = group[0].provider;
          const counts = group.map(() => 0);
          const starts = group.map(()=>Date.now());
          const ends = [...starts];
          const results = await Promise.allSettled(
            group.map(async (source, index) => {
              const report = (count: number) => {
                counts[index] = count;
                live.discovered = scanned + counts.reduce((sum, n) => sum + n, 0);
              };
              return this.serialScan(this.scanLockKey(source.provider, source.tag), async () => {
                check();
                starts[index] = Date.now();
                try {
                  return await this.scanSource(vault, creatorId, binding, source, full, started, signal, settings, report, waitIfPaused);
                } finally {
                  ends[index] = Date.now();
                }
              });
            }),
          );
          await waitIfPaused();
          for (const [index, result] of results.entries()) {
            const source = group[index];
            const evidence=result.status==="rejected"
              ? await sourceFailureEvidence(this.gallery,source,result.reason,signal,settings)
              : {state:"ok" as const};
            checks.push({...source,checked:evidence.state==="confirmed"?Date.now():ends[index],
              elapsed:Math.max(0,ends[index]-starts[index]),result:evidence});
            if (result.status === "rejected") {
              failed.push(source);
              lastError = taskId ? sourceFailure(source.provider,result.reason) : result.reason;
            } else {
              if (internal?.recovery && source.provider===internal.recovery.provider) recoveredRequest(internal.recovery);
              const state = result.value;
              scanned += state.scanned;
              if (state.started < scanStarted) scanStarted = state.started;
              if (state.maxId) maxPostIds[source.provider + "\0" + source.tag] = state.maxId;
              if (state.postCount !== undefined) postCounts[source.provider + "\0" + source.tag] = state.postCount;
              sources.push(source);
            }
          }
          live.discovered = scanned;
          if (binding.policy.mode === "priority" && sources.length && binding.sources[i + 1]?.provider !== group[0].provider) break;
        }
        check();
        if (checks.length) await vault.recordCreatorSources(creatorId,checks);
        const failedSources = [...new Set(failed.map((s) => s.provider))].filter(
          (provider) => !sources.some((s) => s.provider === provider),
        );
        if (!sources.length) throw lastError;
        const successful = {
          ...binding,
          sources,
          failedSources,
          ...(Object.keys(maxPostIds).length ? { maxPostIds } : {}),
          ...(Object.keys(postCounts).length ? { postCounts } : {}),
        };
        const plan = await vault.planCreatorSync(creatorId, full, scanStarted, successful, scanned, automatic, taskId);
        return { plan: syncSummary(plan) };
      }

      if (!saved || saved.id !== input.planId) throw new CreatorInputError("同步计划已变化，请重新检查");
      if (action === "discard") {
        await vault.saveCreatorSync(saved, "discard");
        return { plan: null };
      }
      if (action !== "start") throw new CreatorInputError("未知的同步操作");
      if (saved.review) throw new CreatorInputError("请先在待审核中选择作品");

      const binding = await vault.creatorSyncBinding(creatorId, saved.full).catch((error: unknown) => {
        if (error instanceof NoDownloadSite) {
          throw new CreatorInputError("计划的下载站已停用，请恢复下载站或取消后重新同步");
        }
        throw error;
      });
      if (saved.posts.slice(saved.next).some((post) => !binding.policy.order.includes(post.provider))) {
        throw new CreatorInputError("计划包含已停用的下载站，请取消后重新同步");
      }
      if (binding.folder !== saved.folder) {
        throw new CreatorInputError("目标文件夹已变更，请取消旧计划后重新同步");
      }
      if (binding.sourceVersion !== saved.sourceVersion && !migratedUnusedXSource(saved, binding.sourceVersion)) {
        throw new CreatorInputError("同步来源或规则已变更，请取消旧计划后重新同步");
      }

      const settings = await vault.creatorSettings();
      const allowVideos = typeof binding.rules.includeVideos === "boolean" ? binding.rules.includeVideos : settings.includeVideos;
      settings.includeVideos = allowVideos;
      const recovery = internal?.recovery;
      if (recovery) settings.retries = 0;
      let currentPlan: SyncPlan = saved;
      if (currentPlan.failures) {
        delete currentPlan.failures;
        await vault.saveCreatorSync(currentPlan, "checkpoint");
      }

      live.phase = "index";
      await waitIfPaused();
      if (currentPlan.next < currentPlan.posts.length) {
        await vault.indexCreatorOriginals(creatorId, signal);
      }

      // Bulk pre-check all remaining posts against creator_sync_items & creator_image_signatures ONCE.
      const remaining = currentPlan.posts.slice(currentPlan.next).filter((post) => !post.result);
      const knownCheck = remaining.length > 0
        ? await vault.findKnownCreatorSyncItems(
            creatorId,
            remaining.map((p) => postKey(p)),
            remaining.map((p) => p.md5).filter(Boolean),
            currentPlan.full,
          )
        : { knownKeys: new Set<string>(), knownMd5s: new Set<string>() };

      const vaultStagingDir = join(vault.getCanonicalVaultRoot(), "staging");
      let stagingReady = false;
      const ensureStagingDir = async () => {
        if (stagingReady) return;
        await mkdir(vaultStagingDir, { recursive: true });
        stagingReady = true;
      };

      // Pre-batch custom gallery posts lacking direct mediaUrl into single-session gallery-dl calls.
      let galleryBatchDir: string | null = null;
      const galleryBatchFiles = new Map<string, string>();
      const releaseOutcome = (outcome: DownloadOutcome | undefined) => {
        if (outcome?.kind === "ready") {
          outcome.prepared.release();
          if (outcome.cleanupDir) void rm(outcome.cleanupDir, { recursive: true, force: true }).catch(() => {});
        }
      };

      try {
        if (!recovery && this.gallery.downloadGalleryBatch) {
          const batchCandidates = remaining.filter((post) => {
            if (post.provider !== "gallery" || post.mediaUrl || !post.custom) return false;
            const key = postKey(post);
            if (binding.known.has(key) || binding.known.has(":" + post.id) || (post.md5 && binding.known.has("md5:" + post.md5))) {
              return false;
            }
            if (knownCheck.knownKeys.has(key) || (post.md5 && knownCheck.knownMd5s.has(post.md5))) {
              return false;
            }
            return true;
          });
          if (batchCandidates.length >= 2) {
            galleryBatchDir = await mkdtemp(join(tmpdir(), "raven-creator-batch-"));
            for (let i = 0; i < batchCandidates.length; i += GALLERY_BATCH_CHUNK) {
              check();
              await waitIfPaused();
              const chunk = batchCandidates.slice(i, i + GALLERY_BATCH_CHUNK);
              const downloaded = await this.gallery.downloadGalleryBatch(chunk, galleryBatchDir, signal, settings);
              for (const [id, filePath] of downloaded) galleryBatchFiles.set(id, filePath);
            }
          }
        }

        const totalPosts = currentPlan.posts.length;
        const windowSize = Math.max(1, settings.downloads);
        const maxWindow = windowSize === 1 ? 1 : Math.max(windowSize * 2, 8);
        const multiProvider = new Set(binding.sources.map((s) => s.provider)).size > 1;
        const directNullCountByUrl = new Map<string, number>();
        const deferredFallback: Array<{ postIndex: number; post: Post }> = [];
        let crossProviderGen = 0;
        const committedProviders = new Set<string>();
        const failureState: { first: { index: number; post: Post; reason: unknown } | null } = { first: null };

        const recordDownloadError = (post: Post, error: unknown) => {
          if (!signal.aborted) {
            const classified = classifyDownloadError(error);
            const reason = error instanceof CreatorInputError
              ? error.message
              : classified.code === "unknown"
                ? "下载或文件校验失败，请检查来源及网络"
                : classified.message;
            live.failures.push({ id: post.id, reason });
          }
        };

        const flushBatch = async (entries: CreatorSyncBatchEntry[], cleanupDirs: string[]) => {
          if (entries.length === 0) return;
          live.phase = "save";
          try {
            const result = await vault.commitCreatorSyncBatch(currentPlan, entries);
            currentPlan = result.plan;
            if (result.imported > 0) this.wakeDrain?.();
            const thumbJobs: Array<{ dir: string; path: string; data: Buffer }> = [];
            const dirs = new Set<string>();
            for (const entry of entries) {
              if ((entry.kind !== "newAsset" && entry.kind !== "upgrade") || !entry.image?.thumbnail) continue;
              const hash = entry.prepared.contentHash;
              const dir = join(vault.getCanonicalVaultRoot(), "derived", "thumbs", hash.slice(0, 2), hash.slice(2, 3));
              dirs.add(dir);
              thumbJobs.push({ dir, path: join(dir, `${hash}_v1_480.webp`), data: entry.image.thumbnail });
            }
            if (thumbJobs.length > 0) {
              await Promise.all([...dirs].map((dir) => mkdir(dir, { recursive: true }).catch(() => {})));
              let thumbCursor = 0;
              await Promise.allSettled(
                Array.from({ length: Math.min(THUMB_WRITE_CONCURRENCY, thumbJobs.length) }, async () => {
                  while (thumbCursor < thumbJobs.length) {
                    const job = thumbJobs[thumbCursor++];
                    const tmp = job.path + "." + randomUUID() + ".tmp";
                    try {
                      await writeFile(tmp, job.data, { flag: "wx" });
                      await rename(tmp, job.path);
                    } catch {
                      // The original is committed. On-demand rendering can recover a missing derivative.
                      await unlink(tmp).catch(() => {});
                    }
                  }
                }),
              );
            }
          } finally {
            for (const entry of entries) {
              if (entry.kind === "newAsset" || entry.kind === "upgrade") {
                entry.prepared.release();
              } else if (entry.kind === "reuse" && entry.discardPrepared) {
                entry.discardPrepared.release();
              }
            }
            for (const dir of cleanupDirs) {
              void rm(dir, { recursive: true, force: true }).catch(() => {});
            }
          }
        };

        const runDownloadPass = async (allowDeferredGalleryFallback: boolean) => {
          const startIndex = currentPlan.next;
          if (startIndex >= totalPosts) return;
          const settled = new Map<number, DownloadOutcome>();
          let nextClaim = startIndex;
          let scanCursor = startIndex;
          let stopClaiming = false;
          let hasDeferredFallback = false;
          let workersDone = false;
          const windowWaiters = new Set<() => void>();
          const wakeDownloads = () => {
            for (const wake of windowWaiters) wake();
            windowWaiters.clear();
          };
          let signalCommit: (() => void) | null = null;
          const wakeCommit = () => {
            const fn = signalCommit;
            signalCommit = null;
            fn?.();
          };
          const waitForCommitEvent = (timeout?: number) =>
            new Promise<void>((resolve) => {
              if (workersDone || settled.has(scanCursor)) return resolve();
              if (timeout === undefined) signalCommit = resolve;
              else {
                const timer = setTimeout(wakeCommit, timeout);
                signalCommit = () => { clearTimeout(timer); resolve(); };
              }
            });

          const processOne = async (postIndex: number): Promise<DownloadOutcome> => {
            const post = currentPlan.posts[postIndex];
            const key = postKey(post);
            if (post.result) return { kind: "done", postIndex, key };
            if (
              binding.known.has(key) ||
              binding.known.has(":" + post.id) ||
              (post.md5 && binding.known.has("md5:" + post.md5))
            ) {
              return { kind: "skip", postIndex, key };
            }
            if (knownCheck.knownKeys.has(key) || (post.md5 && knownCheck.knownMd5s.has(post.md5))) {
              return {
                kind: "reuse",
                postIndex,
                key,
                md5: post.md5,
                aliases: post.aliases,
                work: post.provider === "pixiv" && post.pages && post.pages > 1 ? { id: "pixiv:" + post.id, page: post.page ?? 0 } : undefined,
              };
            }

            check();
            live.phase = "download";
            internal?.onDownload?.(settings);
            live.downloading.push(post.id);
            let cleanupDir: string | undefined;
            let tempDirectPath: string | undefined;

            try {
              let filePath: string;
              let ext: string;
              let md5: string;
              let sha256: string;
              let size: number;
              let inMemoryBuffer: Buffer | undefined;
              let moveSource = false;

              const preDownloaded = galleryBatchFiles.get(post.id);
              if (preDownloaded) {
                const info = await inspectDownload("", post, signal, preDownloaded, settings);
                filePath = info.path;
                ext = info.ext;
                md5 = info.md5;
                sha256 = info.sha256;
                size = info.size;
                moveSource = true;
              } else {
                const canDeferFallback = Boolean(
                  allowDeferredGalleryFallback &&
                  post.provider === "gallery" &&
                  post.custom &&
                  !recovery &&
                  this.gallery.downloadGalleryBatch &&
                  this.gallery.downloadDirect &&
                  post.mediaUrl,
                );
                if (
                  canDeferFallback &&
                  post.custom &&
                  (directNullCountByUrl.get(post.custom.url) ?? 0) >= DIRECT_FALLBACK_SHORT_CIRCUIT_THRESHOLD
                ) {
                  return { kind: "fallbackGallery", postIndex, post };
                }

                let directResult: Awaited<ReturnType<NonNullable<GalleryTransport["downloadDirect"]>>> | null = null;
                if (this.gallery.downloadDirect && post.mediaUrl) {
                  await ensureStagingDir();
                  tempDirectPath = join(vaultStagingDir, `sync-dl-${randomUUID()}.tmp`);
                  directResult = await this.gallery.downloadDirect(
                    post,
                    tempDirectPath,
                    signal,
                    settings,
                    { maxInMemoryBytes: IN_MEMORY_IMAGE_MAX_BYTES },
                  );
                  if (!directResult) {
                    await unlink(tempDirectPath).catch(() => {});
                    tempDirectPath = undefined;
                    if (canDeferFallback && post.custom) {
                      directNullCountByUrl.set(post.custom.url, (directNullCountByUrl.get(post.custom.url) ?? 0) + 1);
                      return { kind: "fallbackGallery", postIndex, post };
                    }
                  } else if (post.provider === "gallery" && post.custom) {
                    directNullCountByUrl.set(post.custom.url, 0);
                  }
                }

                if (directResult && tempDirectPath) {
                  filePath = tempDirectPath;
                  ext = directResult.ext;
                  md5 = directResult.md5;
                  sha256 = directResult.sha256;
                  size = directResult.size;
                  inMemoryBuffer = directResult.buffer;
                  delete directResult.buffer;
                  moveSource = true;
                } else {
                  cleanupDir = await mkdtemp(join(tmpdir(), "raven-creator-item-"));
                  await this.gallery.download(post, cleanupDir, signal, settings);
                  const info = await inspectDownload(cleanupDir, post, signal, undefined, settings);
                  filePath = info.path;
                  ext = info.ext;
                  md5 = info.md5;
                  sha256 = info.sha256;
                  size = info.size;
                  moveSource = true;
                }
              }

              if (binding.known.has("md5:" + md5)) {
                if (tempDirectPath) {
                  await unlink(tempDirectPath).catch(() => {});
                  tempDirectPath = undefined;
                }
                if (cleanupDir) {
                  await rm(cleanupDir, { recursive: true, force: true }).catch(() => {});
                  cleanupDir = undefined;
                }
                return { kind: "skip", postIndex, key };
              }

              const image = ["png", "jpg", "webp", "avif"].includes(ext)
                ? await imageVersion(inMemoryBuffer ?? filePath, size, true).catch(() => undefined)
                : undefined;
              inMemoryBuffer = undefined;
              const meta = image
                ? { width: image.width, height: image.height }
                : await readFormatMetadata(filePath, ext).catch(() => null);

              await waitIfPaused();
              const prepared = await vault.prepareSyncObject({
                sourcePath: filePath,
                precomputedSha256: sha256,
                precomputedSize: size,
                moveSource,
                skipPerFileFsync: true,
              });
              // If prepareSyncObject moved the file, clear tempDirectPath so error paths won't unlink a moved path.
              tempDirectPath = undefined;

              const precheckGen = crossProviderGen;
              const precomputedMatch = image
                ? await vault.findCreatorPerceptualMatch(creatorId, image, key, prepared.dstPath).catch(() => null)
                : undefined;

              const url = postUrl(post);
              return {
                kind: "ready",
                postIndex,
                key,
                md5,
                aliases: post.aliases,
                work: post.provider === "pixiv" && post.pages && post.pages > 1 ? { id: "pixiv:" + post.id, page: post.page ?? 0 } : undefined,
                name: key.replaceAll(":", "_"),
                ext,
                width: meta?.width ?? 0,
                height: meta?.height ?? 0,
                sourceUrl: url,
                sourceDomain: new URL(url).hostname,
                tags: post.tags,
                filePath: prepared.dstPath,
                image,
                precheckGen,
                precomputedMatch,
                prepared,
                cleanupDir,
              };
            } catch (error) {
              if (tempDirectPath) await unlink(tempDirectPath).catch(() => {});
              if (cleanupDir) await rm(cleanupDir, { recursive: true, force: true }).catch(() => {});
              recordDownloadError(post, error);
              return { kind: "failed", postIndex, post, reason: error };
            } finally {
              const idx = live.downloading.indexOf(post.id);
              if (idx >= 0) live.downloading.splice(idx, 1);
            }
          };

          const commitLoop = async () => {
            const pendingEntries: CreatorSyncBatchEntry[] = [];
            const pendingDirs: string[] = [];
            const pendingImages: Array<{ image: ImageVersion; providerPrefix: string }> = [];
            const pendingMatchedUids = new Set<string>();
            let flushAt = 0;

            const flush = async () => {
              if (pendingEntries.length === 0) return;
              const entries = pendingEntries.splice(0, pendingEntries.length);
              const dirs = pendingDirs.splice(0, pendingDirs.length);
              flushAt = 0;
              pendingImages.length = 0;
              pendingMatchedUids.clear();
              await flushBatch(entries, dirs);
            };

            let activeOutcome: DownloadOutcome | null = null;
            try {
              while (true) {
                while (settled.has(scanCursor)) {
                  await waitIfPaused();
                  const outcome = settled.get(scanCursor)!;
                  settled.delete(scanCursor);
                  scanCursor += 1;
                  if (windowSize > 1) wakeDownloads();
                  activeOutcome = outcome;

                  if (outcome.kind === "failed") {
                    if (!failureState.first) {
                      failureState.first = { index: outcome.postIndex, post: outcome.post, reason: outcome.reason };
                      stopClaiming = true;
                    }
                    activeOutcome = null;
                    continue;
                  }

                  if (outcome.kind === "fallbackGallery") {
                    deferredFallback.push({ postIndex: outcome.postIndex, post: outcome.post });
                    hasDeferredFallback = true;
                    activeOutcome = null;
                    continue;
                  }

                  const keepCursor = failureState.first !== null || hasDeferredFallback;

                  if (outcome.kind === "done") {
                    pendingEntries.push({ kind: "done", postIndex: outcome.postIndex, key: outcome.key, keepCursor });
                    activeOutcome = null;
                  } else if (outcome.kind === "skip") {
                    pendingEntries.push({ kind: "skip", postIndex: outcome.postIndex, key: outcome.key, keepCursor });
                    activeOutcome = null;
                  } else if (outcome.kind === "reuse") {
                    pendingEntries.push({
                      kind: "reuse",
                      postIndex: outcome.postIndex,
                      key: outcome.key,
                      md5: outcome.md5,
                      aliases: outcome.aliases,
                      work: outcome.work,
                      keepCursor,
                    });
                    activeOutcome = null;
                  } else {
                    let entry: CreatorSyncBatchEntry | null = null;
                    const providerPrefix = outcome.key.split(":")[0] + ":";
                    if (outcome.image) {
                      // If an earlier item in the same unflushed batch could perceptually match, flush first so DB sees it.
                      const mightMatchPending = pendingImages.some(
                        (prev) =>
                          prev.providerPrefix !== providerPrefix &&
                          Math.abs(prev.image.light - outcome.image!.light) <= 2 &&
                          sameImage(prev.image.pixels, outcome.image!.pixels),
                      );
                      if (mightMatchPending) await flush();

                      let match = mightMatchPending || crossProviderGen !== outcome.precheckGen
                        ? await vault.findCreatorPerceptualMatch(creatorId, outcome.image, outcome.key, outcome.filePath)
                        : outcome.precomputedMatch ?? null;
                      if (match && pendingMatchedUids.has(match.uid)) {
                        await flush();
                        match = await vault.findCreatorPerceptualMatch(
                          creatorId,
                          outcome.image,
                          outcome.key,
                          outcome.filePath,
                        );
                      }
                      if (match) {
                        pendingMatchedUids.add(match.uid);
                        if (match.upgrade) {
                          pendingImages.push({ image: outcome.image, providerPrefix });
                          entry = {
                            kind: "upgrade",
                            postIndex: outcome.postIndex,
                            key: outcome.key,
                            md5: outcome.md5,
                            aliases: outcome.aliases,
                            work: outcome.work,
                            ext: outcome.ext,
                            width: outcome.width,
                            height: outcome.height,
                            sourceUrl: outcome.sourceUrl,
                            sourceDomain: outcome.sourceDomain,
                            image: outcome.image,
                            upgrade: { uid: match.uid, version: match.version },
                            prepared: outcome.prepared,
                            keepCursor,
                          };
                        } else {
                          entry = {
                            kind: "reuse",
                            postIndex: outcome.postIndex,
                            key: outcome.key,
                            md5: outcome.md5,
                            aliases: outcome.aliases,
                            work: outcome.work,
                            matchAssetId: match.matchId,
                            keepCursor,
                            discardPrepared: outcome.prepared,
                          };
                          if (outcome.cleanupDir) {
                            pendingDirs.push(outcome.cleanupDir);
                          }
                        }
                      }
                    }
                    if (!entry) {
                      entry = {
                        kind: "newAsset",
                        postIndex: outcome.postIndex,
                        key: outcome.key,
                        md5: outcome.md5,
                        aliases: outcome.aliases,
                        work: outcome.work,
                        name: outcome.name,
                        ext: outcome.ext,
                        width: outcome.width,
                        height: outcome.height,
                        sourceUrl: outcome.sourceUrl,
                        sourceDomain: outcome.sourceDomain,
                        tags: outcome.tags,
                        image: outcome.image,
                        prepared: outcome.prepared,
                        keepCursor,
                      };
                      if (outcome.image) {
                        pendingImages.push({ image: outcome.image, providerPrefix });
                      }
                    }
                    if (entry.kind === "newAsset" || entry.kind === "upgrade") {
                      if (multiProvider || (committedProviders.size > 0 && !committedProviders.has(providerPrefix))) {
                        crossProviderGen += 1;
                      }
                      committedProviders.add(providerPrefix);
                    }
                    pendingEntries.push(entry);
                    if (outcome.cleanupDir && entry.kind !== "reuse") {
                      pendingDirs.push(outcome.cleanupDir);
                    }
                    activeOutcome = null;
                  }

                  if (!flushAt) flushAt = Date.now() + 250;
                  if (windowSize === 1 || pendingEntries.length >= COMMIT_BATCH_MAX || Date.now() >= flushAt) {
                    await flush();
                  }
                }

                if (pendingEntries.length > 0) {
                  if (windowSize > 1 && !workersDone && !stopClaiming && Date.now() < flushAt) {
                    await waitForCommitEvent(flushAt - Date.now());
                    continue;
                  }
                  await flush();
                }

                if (windowSize === 1) wakeDownloads();
                if (workersDone && scanCursor >= nextClaim && !settled.has(scanCursor)) {
                  break;
                }
                await waitForCommitEvent();
              }
            } catch (error) {
              stopClaiming = true;
              throw error;
            } finally {
              if (activeOutcome) {
                releaseOutcome(activeOutcome);
                activeOutcome = null;
              }
              for (const entry of pendingEntries) {
                if (entry.kind === "newAsset" || entry.kind === "upgrade") entry.prepared.release();
                else if (entry.kind === "reuse" && entry.discardPrepared) entry.discardPrepared.release();
              }
              for (const dir of pendingDirs) {
                void rm(dir, { recursive: true, force: true }).catch(() => {});
              }
            }
          };

          let inFlight = 0;
          const downloadWorker = async () => {
            while (!stopClaiming) {
              if (signal.aborted) {
                stopClaiming = true;
                break;
              }
              if (live.paused) {
                await waitIfPaused().catch(() => {
                  stopClaiming = true;
                });
                if (stopClaiming) break;
              }
              if (nextClaim >= totalPosts) break;
              if ((recovery && inFlight >= recovery.current) || nextClaim - scanCursor >= maxWindow) {
                await new Promise<void>((resolve) => windowWaiters.add(resolve));
                continue;
              }
              const idx = nextClaim++;
              inFlight++;
              let outcome: DownloadOutcome;
              try {
                outcome = await processOne(idx);
              } finally {
                inFlight--;
                if (recovery) wakeDownloads();
              }
              if (recovery && outcome.kind==="ready") recoveredRequest(recovery);
              settled.set(idx, outcome);
              if (outcome.kind === "failed") {
                stopClaiming = true;
              }
              wakeCommit();
              if (outcome.kind === "failed") break;
            }
          };

          const workerCount = Math.min(windowSize, Math.max(1, totalPosts - startIndex));
          const commitPromise = commitLoop();
          commitPromise.catch(() => {
            stopClaiming = true;
            wakeDownloads();
          });
          try {
            await Promise.all(Array.from({ length: workerCount }, () => downloadWorker()));
          } finally {
            workersDone = true;
            wakeCommit();
          }
          try {
            await commitPromise;
          } finally {
            // Drain after both download workers and commitLoop have fully settled so no in-flight lease leaks.
            for (const leftover of settled.values()) releaseOutcome(leftover);
            settled.clear();
          }
        };

        await runDownloadPass(true);
        if (deferredFallback.length > 0 && !failureState.first && this.gallery.downloadGalleryBatch) {
          check();
          await waitIfPaused();
          if (!galleryBatchDir) {
            galleryBatchDir = await mkdtemp(join(tmpdir(), "raven-creator-batch-"));
          }
          const fallbackPosts = deferredFallback.map((item) => item.post);
          for (let i = 0; i < fallbackPosts.length; i += GALLERY_BATCH_CHUNK) {
            check();
            await waitIfPaused();
            const chunk = fallbackPosts.slice(i, i + GALLERY_BATCH_CHUNK);
            const downloaded = await this.gallery.downloadGalleryBatch(chunk, galleryBatchDir, signal, settings);
            for (const [id, filePath] of downloaded) galleryBatchFiles.set(id, filePath);
          }
          await runDownloadPass(false);
        }

        check();
        const firstFailure = failureState.first;
        if (firstFailure) {
          const failure = live.failures.find((item) => item.id === firstFailure.post.id);
          currentPlan.failures = live.failures;
          await vault.saveCreatorSync(currentPlan, "checkpoint");
          if (failure && taskId) {
            throw sourceFailure(firstFailure.post.provider, firstFailure.reason, "失败 #" + firstFailure.post.id + " · ");
          }
          throw firstFailure.reason;
        }
      } finally {
        if (galleryBatchDir) {
          await rm(galleryBatchDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      await waitIfPaused();
      await vault.saveCreatorSync(currentPlan, "finish");
      return { completed: syncSummary(currentPlan) };
    } catch (error) {
      check();
      throw error;
    } finally {
      this.activeRuns.delete(creatorId);
      if (this.pendingImport && !this.draining && this.current() === vault) this.kick();
    }
  }
}
