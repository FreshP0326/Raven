import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MissingFormatTool, isFormatTool } from "./format-tools.js";
import type { ViewerDatabase } from "./db.js";
import { resolveInsideRoot, safeRelativePath } from "./lib/paths.js";
import { workerPluginFor, type PreviewRenderer } from "./media-types.js";
import type { PreviewRenderJob } from "./preview-renderers.js";

export type PreviewJobState = "idle" | "queued" | "rendering" | "ready" | "fallback" | "failed" | "busy";

export interface PreviewStatus {
  state: PreviewJobState;
  renderer: PreviewRenderer | "native" | "thumbnail-fallback";
  message: string | null;
  pollAfterMs: number | null;
}

interface QueuedJob {
  id: string;
  key: string;
  sourceVersion: number;
  render: PreviewRenderJob;
}

function previewWorkerEntrypoint(): string {
  const compiled = fileURLToPath(new URL("./preview-worker.js", import.meta.url));
  if (existsSync(compiled)) return compiled;

  const source = fileURLToPath(new URL("./preview-worker.ts", import.meta.url));
  if (existsSync(source)) return source;

  throw new Error("找不到预览工作进程入口");
}

function previewWorkerExecArgv(entrypoint: string): string[] {
  const inherited: string[] = [];
  const argumentsWithValues = new Set(["--eval", "-e", "--print", "-p"]);
  for (let index = 0; index < process.execArgv.length; index += 1) {
    const argument = process.execArgv[index];
    if (argument.startsWith("--max-old-space-size")) continue;
    if (argumentsWithValues.has(argument)) {
      index += 1;
      continue;
    }
    if (/^(?:--eval|--print)=/.test(argument)) continue;
    inherited.push(argument);
  }

  if (entrypoint.endsWith(".js")) {
    return ["--max-old-space-size=768"];
  }
  return [...inherited, "--max-old-space-size=768"];
}

export function previewLimits(renderer: PreviewRenderer) {
  return {
    maxPixels: 100_000_000,
    maxSourceBytes: renderer === "clip-embedded" || renderer === "package-preview" ? 1024 ** 3 : 256 * 1024 ** 2,
    maxEmbeddedBytes: 32 * 1024 ** 2,
  };
}

export class PreviewWorker {
  private child?: ChildProcess;
  private idle?: NodeJS.Timeout;
  private tail = Promise.resolve();
  private generation = 0;
  private pending?: { resolve: () => void; reject: (error: Error) => void };

  close(): void {
    this.generation++;
    this.terminate(new Error("预览服务正在关闭"));
  }

  private terminate(error: Error) {
    clearTimeout(this.idle);
    const child = this.child;
    this.child = undefined;
    this.pending?.reject(error);
    this.pending = undefined;
    child?.kill();
  }

  private spawn() {
    const entry = previewWorkerEntrypoint();
    const options: ForkOptions & { windowsHide: boolean } = {
      execArgv: previewWorkerExecArgv(entry), serialization: "advanced", windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    };
    const child = fork(entry, [], options);
    this.child = child;
    child.once("error", error => {
      if (child === this.child) this.terminate(error);
    });
    child.once("exit", code => {
      if (child === this.child) this.terminate(new Error(`预览工作进程异常退出：${code}`));
    });
    child.on("message", (message: { ok?: boolean; missingTool?: unknown; error?: string }) => {
      if (child !== this.child || !this.pending) return;
      const job = this.pending;
      this.pending = undefined;
      if (isFormatTool(message.missingTool)) job.reject(new MissingFormatTool(message.missingTool));
      else if (message.ok) job.resolve();
      else job.reject(new Error(message.error ?? "预览处理失败"));
      this.idle = setTimeout(() => this.terminate(new Error("预览进程空闲")), 30_000).unref();
    });
    return child;
  }

  run(render: PreviewRenderJob): Promise<void> {
    const generation = this.generation;
    const result = this.tail.then(async () => {
      if (generation !== this.generation) throw new Error("预览服务正在关闭");
      if (process.env.VITEST) return (await import("./preview-renderers.js")).renderPreviewJob(render);
      clearTimeout(this.idle);
      const child = this.child ?? this.spawn();
      const done = new Promise<void>((resolve, reject) => { this.pending = { resolve, reject }; });
      const job = this.pending;
      const timer = setTimeout(() => this.terminate(new Error("预览处理超时")),
        render.renderer === "clip-embedded" ? 60_000 : 45_000).unref();
      try {
        child.send(render, error => {
          if (error && this.pending === job) this.terminate(error);
        });
        await done;
      } finally {
        clearTimeout(timer);
        if (this.pending === job) this.pending = undefined;
      }
    });
    this.tail = result.catch(() => {});
    return result;
  }
}

export class DesignPreviewService {
  private readonly statuses = new Map<string, PreviewStatus & { key: string }>();
  private readonly queue: QueuedJob[] = [];
  private running = false;
  private closed = false;
  private readonly worker = new PreviewWorker();

  constructor(
    private readonly db: ViewerDatabase,
    private readonly getLibraryPath: () => string | null,
    private readonly cacheDir: string,
    private readonly maxSize = 2048,
    private readonly queueSize = 8,
    private readonly persistPaths: (id: string, thumbnailPath: string | null, originalPath: string | null) => void = () => undefined,
    private readonly maxCacheBytes = 10 * 1024 ** 3,
  ) {}

  async prepare(id: string, includeDeleted = false): Promise<PreviewStatus> {
    if (this.closed) return { state: "fallback", renderer: "thumbnail-fallback", message: "预览服务正在关闭", pollAfterMs: null };
    const item = this.db.getMediaItem(id, includeDeleted);
    const libraryPath = this.getLibraryPath();
    if (!item || !libraryPath) return { state: "fallback", renderer: "thumbnail-fallback", message: "素材库当前不可用", pollAfterMs: null };
    const renderer = workerPluginFor(item.ext)?.renderer;
    if (!renderer) return { state: "fallback", renderer: "thumbnail-fallback", message: "该格式使用缩略图或浏览器原生预览", pollAfterMs: null };
    const paths = await this.resolvePaths(id, item.name, item.ext, item.thumbnailPath, item.originalPath, libraryPath);
    if (!paths.original) return { state: "fallback", renderer: "thumbnail-fallback", message: "原文件不存在", pollAfterMs: null };
    const sourcePath = await resolveInsideRoot(libraryPath, paths.original);
    const sourceInfo = await stat(sourcePath);
    const sourceVersion = Math.max(Math.floor(sourceInfo.mtimeMs), item.size, item.mtime, item.modificationTime);
    const key = `${id}-${sourceVersion}-${sourceInfo.size}-${renderer}-v1-${this.maxSize}`;
    const current = this.statuses.get(id);
    if (current?.key === key && current.state !== "ready") return current;
    const cached = this.db.getMediaCache(id, "preview");
    if (cached?.sourceVersion === sourceVersion) {
      const path = join(this.cacheDir, cached.relativePath);
      if (existsSync(path)) {
        const ready = { state: "ready", renderer, message: "预览已缓存", pollAfterMs: null, key } satisfies PreviewStatus & { key: string };
        this.statuses.set(id, ready);
        return ready;
      }
    }
    const destinationPath = join(this.cacheDir, "design", `${key}.webp`);
    if (existsSync(destinationPath)) {
      const relativePath = safeRelativePath(this.cacheDir, destinationPath);
      if (relativePath) {
        this.db.upsertMediaCache(id, "preview", relativePath, sourceVersion);
        const ready = { state: "ready", renderer, message: "预览已缓存", pollAfterMs: null, key } satisfies PreviewStatus & { key: string };
        this.statuses.set(id, ready);
        return ready;
      }
    }
    await mkdir(join(this.cacheDir, "design"), { recursive: true });
    await mkdir(join(this.cacheDir, "tmp"), { recursive: true });
    const thumbnailPath = paths.thumbnail ? await resolveInsideRoot(libraryPath, paths.thumbnail).catch(() => null) : null;
    const latest = this.statuses.get(id);
    if (latest?.key === key && latest !== current) return latest;
    if (this.closed) return { state: "fallback", renderer, message: "预览服务正在关闭", pollAfterMs: null };
    if (this.queue.length >= this.queueSize) {
      return { state: "busy", renderer, message: "预览队列繁忙，请稍后重试", pollAfterMs: 1_500 };
    }
    const job: QueuedJob = {
      id,
      key,
      sourceVersion,
      render: {
        renderer,
        sourcePath,
        extension: item.ext,
        thumbnailPath,
        destinationPath,
        temporaryPath: join(this.cacheDir, "tmp", `${key}.${process.pid}.tmp`),
        maxSize: renderer === "video-frame" ? 480 : this.maxSize,
        ...previewLimits(renderer),
      },
    };
    this.queue.push(job);
    const queued = { state: "queued", renderer, message: "等待处理", pollAfterMs: 350, key } satisfies PreviewStatus & { key: string };
    this.statuses.set(id, queued);
    this.pump();
    return queued;
  }

  status(id: string): PreviewStatus {
    return this.statuses.get(id) ?? { state: "idle", renderer: "thumbnail-fallback", message: null, pollAfterMs: null };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.queue.length = 0;
    this.worker.close();
  }

  private pump(): void {
    if (this.running || this.closed) return;
    const job = this.queue.shift();
    if (!job) return;
    this.running = true;
    this.statuses.set(job.id, { state: "rendering", renderer: job.render.renderer, message: job.render.renderer === "clip-embedded" ? "正在提取内嵌预览" : "正在生成预览", pollAfterMs: 500, key: job.key });
    void this.run(job).then(() => {
      const relativePath = safeRelativePath(this.cacheDir, job.render.destinationPath);
      if (!relativePath) throw new Error("预览缓存路径无效");
      this.db.upsertMediaCache(job.id, "preview", relativePath, job.sourceVersion);
      this.statuses.set(job.id, { state: "ready", renderer: job.render.renderer, message: "预览已缓存", pollAfterMs: null, key: job.key });
      void this.trimCache().catch(() => undefined);
    }).catch((error: unknown) => {
      this.statuses.set(job.id, {
        state: "fallback",
        renderer: "thumbnail-fallback",
        message: error instanceof Error ? error.message : "预览处理失败，已使用缩略图",
        pollAfterMs: null,
        key: job.key,
      });
    }).finally(() => {
      this.running = false;
      this.pump();
    });
  }

  private async trimCache(): Promise<void> {
    const directory = join(this.cacheDir, "design");
    const entries = await readdir(directory, { withFileTypes: true });
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".webp")) continue;
      const path = join(directory, entry.name);
      const info = await stat(path);
      files.push({ path, size: info.size, mtimeMs: info.mtimeMs });
    }
    let total = files.reduce((sum, file) => sum + file.size, 0);
    if (total <= this.maxCacheBytes) return;
    files.sort((left, right) => left.mtimeMs - right.mtimeMs);
    for (const file of files) {
      await rm(file.path, { force: true });
      total -= file.size;
      if (total <= this.maxCacheBytes) break;
    }
  }

  private run(job: QueuedJob): Promise<void> {
    return this.worker.run(job.render);
  }

  private async resolvePaths(
    id: string,
    name: string,
    extension: string,
    knownThumbnail: string | null,
    knownOriginal: string | null,
    libraryPath: string,
  ): Promise<{ thumbnail: string | null; original: string | null }> {
    if (knownOriginal && (knownThumbnail || !["psd", "clip", "pdf"].includes(extension))) {
      return { thumbnail: knownThumbnail, original: knownOriginal };
    }
    const itemDir = join(libraryPath, "images", `${id}.info`);
    const files = await readdir(itemDir);
    const normalized = extension.toLocaleLowerCase();
    const expected = `${name}.${normalized}`.toLocaleLowerCase();
    const originalName = files.find((file) => file.toLocaleLowerCase() === expected)
      ?? files.find((file) => !/_thumbnail\./i.test(file) && extname(file).slice(1).toLocaleLowerCase() === normalized)
      ?? null;
    const thumbnailName = files.find((file) => /_thumbnail\.[^.]+$/i.test(file)) ?? null;
    const thumbnail = thumbnailName ? safeRelativePath(libraryPath, join(itemDir, thumbnailName)) : null;
    const original = originalName ? safeRelativePath(libraryPath, join(itemDir, originalName)) : null;
    this.persistPaths(id, thumbnail, original);
    return { thumbnail, original };
  }
}
