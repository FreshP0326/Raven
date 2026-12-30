import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { remoteResponse, webUrl } from "./collect-routes.js";
import { IMPORT_MAX_FILE_BYTES, validateImportPath } from "./import-service.js";
import { linkLabels, linkName, videoSource, type LinkBatch, type LinkInput, type LinkTask } from "./links.js";
import { classifyMediaType } from "./media-types.js";

interface Storage {
  root: string;
  active: () => string;
  folderExists: (id: string) => Promise<boolean>;
  save: (batch: LinkBatch, path: string, name: string, url: string) => Promise<string | undefined>;
  sync?: (profile: string) => Promise<boolean>;
}

function parseInput(input: LinkInput): LinkTask {
  const url = webUrl(input?.url);
  const kind = input.kind;
  if (typeof kind !== "string" || !Object.hasOwn(linkLabels, kind) || (kind === "video" && !videoSource(url))) throw new Error("链接类型无效");
  return { url: url.href, kind, title: typeof input.title === "string" ? input.title.trim().slice(0, 150) : undefined, state: "queued", received: 0 };
}

async function downloadFile(task: LinkTask, path: string, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(15 * 60_000)]);
  const { response, url } = await remoteResponse(webUrl(task.url), signal);
  const length = Number(response.headers["content-length"]);
  if (length > IMPORT_MAX_FILE_BYTES) {
    response.destroy();
    throw new Error("文件超过 1 GiB");
  }
  if (length > 0) task.total = length;
  response.setTimeout?.(30_000, () => response.destroy(new Error("下载超时")));
  await pipeline(response, new Transform({
    transform(chunk: Buffer, _encoding, done) {
      task.received += chunk.length;
      done(task.received > IMPORT_MAX_FILE_BYTES ? new Error("文件超过 1 GiB") : null, chunk);
    },
  }), createWriteStream(path, { flags: "wx" }), { signal });
  if (!task.received || (task.total && task.total !== task.received)) throw new Error("文件为空或下载不完整");
  const { fileTypeFromFile } = await import("file-type");
  const detected = await fileTypeFromFile(path);
  if (!detected) throw new Error("未识别到文件，请检查直链或改存书签");
  const ext = detected.mime === "video/x-ms-asf" ? "wmv" : detected.ext;
  const type = classifyMediaType(ext);
  const expected = task.kind === "movie" ? "video" : task.kind;
  if (expected === "file" ? !["image", "animation", "audio", "video", "font"].includes(type) && !["pdf", "psd", "psb", "zip", "7z", "rar"].includes(ext)
    : expected !== type && !(expected === "image" && type === "animation")) throw new Error("内容与所选类型不符，请改用文件直链");
  const name = linkName(url, task.title);
  return name.replace(/\.[a-z0-9]{1,5}$/i, "") + "." + ext;
}

export function registerLinkQueue(app: FastifyInstance, admin: (req: FastifyRequest, reply: FastifyReply) => Promise<boolean>, storage: Storage) {
  const batches: LinkBatch[] = [];
  const live = new Map<LinkTask, AbortController>();
  let running: Promise<void> | undefined;
  let closing = false;
  const current = () => batches.filter(batch => batch.profileId === storage.active());
  const activeUrls = (folderId: string | null) => new Set(current()
    .filter(batch => !batch.finished && batch.folderId === folderId)
    .flatMap(batch => batch.tasks.map(task => task.url)));
  const cache = (profile: string) => join(storage.root, "bookmarks", encodeURIComponent(profile));

  async function execute(batch: LinkBatch, task: LinkTask) {
    const control = new AbortController();
    live.set(task, control);
    task.state = "downloading";
    let dir: string | undefined;
    try {
      if (batch.profileId !== storage.active()) throw new Error("活动图库已切换");
      const root = cache(batch.profileId);
      await mkdir(root, { recursive: true });
      dir = await mkdtemp(join(root, "incoming-"));
      const path = join(dir, "source");
      const page = task.kind === "bookmark" || task.kind === "video"
        ? await (await import("./bookmarks.js")).bookmark(task, control.signal)
        : null;
      let name: string;
      if (page) {
        name = linkName(new URL(task.url), page.info.title) + ".url";
        await writeFile(path, "[InternetShortcut]\r\nURL=" + task.url + "\r\n");
      } else name = await downloadFile(task, path, control.signal);
      task.filename = name;
      control.signal.throwIfAborted();
      const error = validateImportPath(name, name);
      if (error) throw new Error(error);
      if (batch.profileId !== storage.active() || (batch.folderId && !await storage.folderExists(batch.folderId))) throw new Error("图库或目标目录已变化");
      control.signal.throwIfAborted();
      task.state = "saving";
      task.itemId = await storage.save(batch, path, name, task.url);
      task.state = "done";
      if (page && task.itemId && /^[\w-]+$/.test(task.itemId)) {
        const base = join(root, task.itemId);
        try {
          if (page.cover) await writeFile(base + ".webp", page.cover);
          await writeFile(base + ".json", JSON.stringify(page.info));
        } catch { task.error = "已收藏，封面缓存写入失败"; }
      }
      if (!task.itemId) task.error = "已入库，未取得 ID，无法直接撤销";
    } catch (error) {
      task.uncertain = task.state === "saving" && !(error instanceof ConfirmedFailure);
      task.state = control.signal.aborted ? "canceled" : "failed";
      const message = error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "下载失败，请检查链接";
      task.error = task.uncertain ? "入库结果未确认，请检查图库" : message;
    } finally {
      live.delete(task);
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function drain() {
    while (!closing) {
      const batch = batches.find(row => !row.finished);
      if (!batch) break;
      const worker = async () => {
        while (!closing) {
          const task = batch.tasks.find(row => row.state === "queued");
          if (!task) return;
          await execute(batch, task);
        }
      };
      await Promise.all(Array.from({ length: 8 }, worker));
      if (storage.sync && batch.tasks.some(row => row.state === "done")) {
        if (!await storage.sync(batch.profileId).catch(() => false)) batch.warning = "已写入，请稍后刷新图库";
      }
      batch.finished = true;
    }
  }
  function start() {
    running ??= drain().finally(() => { running = undefined; });
  }
  function cancel(task: LinkTask) {
    if (task.state === "queued") task.state = "canceled";
    if (task.state === "downloading") live.get(task)?.abort();
  }
  app.addHook("onClose", async () => {
    closing = true;
    for (const task of live.keys()) cancel(task);
    await running;
  });
  app.get("/api/admin/links", async (req, reply) => {
    if (!await admin(req, reply)) return;
    return reply.header("Cache-Control", "no-store").send(current());
  });
  app.post<{ Body: { profileId: string; folderId: string | null; label: string; links: LinkInput[] } }>("/api/admin/links", async (req, reply) => {
    if (!await admin(req, reply)) return;
    const { profileId, folderId, label, links } = req.body ?? {};
    if (profileId !== storage.active() || (folderId !== null && (typeof folderId !== "string" || !folderId || !await storage.folderExists(folderId)))) return reply.code(409).send({ error: "请重新选择目标目录" });
    if (!Array.isArray(links) || !links.length || links.length > 500 || typeof label !== "string") return reply.code(400).send({ error: "每批支持 1 至 500 条链接" });
    const seen = activeUrls(folderId);
    let tasks: LinkTask[];
    try {
      tasks = links.map(parseInput).filter(task => {
        if (seen.has(task.url)) return false;
        seen.add(task.url);
        return true;
      });
    } catch { return reply.code(400).send({ error: "网址或链接类型无效" }); }
    if (!tasks.length) return reply.code(409).send({ error: "这些链接已在队列中" });
    if (batches.length >= 20) {
      const index = batches.findIndex(batch => batch.finished);
      if (index < 0) return reply.code(429).send({ error: "队列已满，请稍后再试" });
      batches.splice(index, 1);
    }
    const batch: LinkBatch = { id: randomUUID(), profileId, folderId, label: label.slice(0, 150), tasks, finished: false };
    batches.push(batch);
    start();
    return reply.code(202).send(batch);
  });
  app.post<{ Params: { id: string }; Body: { action: string; index?: number; url?: string } }>("/api/admin/links/:id", async (req, reply) => {
    if (!await admin(req, reply)) return;
    const batch = current().find(row => row.id === req.params.id);
    if (!batch) return reply.code(404).send({ error: "任务已结束" });
    const { action, index, url } = req.body ?? {};
    const task = Number.isInteger(index) && index !== undefined ? batch.tasks[index] : undefined;
    if (action === "cancel" && index === undefined) batch.tasks.forEach(cancel);
    else if (action === "cancel" && task) cancel(task);
    else if (action === "dismiss" && batch.finished) batches.splice(batches.indexOf(batch), 1);
    else if (action === "retry" && batch.finished && task && !task.uncertain && ["failed", "canceled"].includes(task.state)) {
      try {
        const replacement = parseInput({ ...task, url: url ?? task.url });
        if (activeUrls(batch.folderId).has(replacement.url)) return reply.code(409).send({ error: "该链接已在队列中" });
        if (batch.tasks.some(other => other !== task && other.url === replacement.url)) {
          return reply.code(409).send({ error: "本批已有此链接" });
        }
        batch.tasks[index!] = replacement;
      } catch { return reply.code(400).send({ error: "链接无效" }); }
      batch.finished = false;
      batch.warning = undefined;
      start();
    } else return reply.code(409).send({ error: "该操作已不可用" });
    return { ok: true };
  });
  app.get<{ Params: { file: string } }>("/api/admin/bookmarks/:file", async (req, reply) => {
    if (!await admin(req, reply)) return;
    const file = req.params.file;
    if (!/^[\w-]{1,128}\.(json|webp)$/.test(file)) return reply.code(400).send();
    const bytes = await readFile(join(cache(storage.active()), file)).catch(() => null);
    if (!bytes) return file.endsWith(".json") ? reply.type("application/json").send("null") : reply.code(404).send();
    return reply.header("Cache-Control", "private, no-store").type(file.endsWith(".json") ? "application/json" : "image/webp").send(bytes);
  });
}

export class ConfirmedFailure extends Error {}
