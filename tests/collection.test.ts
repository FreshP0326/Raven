import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLinkQueue } from "../src/server/link-queue.js";
import { videoSource, type LinkBatch } from "../src/server/links.js";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import sharp from "sharp";
import { noteEntry, parseLinks } from "../src/client/import/collection";
import { registerCollectRoutes } from "../src/server/collect-routes.js";

const httpsGet = vi.hoisted(() => vi.fn());
vi.mock("node:https", async importOriginal => ({
  ...await importOriginal<typeof import("node:https")>(),
  get: httpsGet,
}));

describe("收藏", () => {
  it("按原始字节返回图片，并逐次检查重定向目标", async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    httpsGet.mockImplementation((url: URL, _options: unknown, receive: (stream: Readable) => void) => {
      const redirect = url.pathname === "/redirect";
      receive(Object.assign(Readable.from([png]), {
        statusCode: redirect ? 302 : 200,
        headers: redirect ? { location: "https://127.0.0.1/image" } : {},
      }));
      return new EventEmitter();
    });
    const app = Fastify();
    registerCollectRoutes(app, async () => true);
    try {
      const post = (path: string) => app.inject({ method: "POST", url: "/api/admin/collect/image", payload: { url: "https://1.1.1.1/" + path } });
      const image = await post("image");
      expect(image.headers["content-type"]).toBe("image/png");
      expect(image.rawPayload).toEqual(png);
      const blocked = await post("redirect");
      expect(blocked.statusCode).toBe(422);
      expect(blocked.json().error).toMatch(/公网/);
      expect(httpsGet).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  });

  it("区分视频平台和媒体直链，只为可信站点生成播放器", () => {
    const rows = parseLinks("https://youtu.be/abcdef12345?t=12\nhttps://www.bilibili.com/video/BV1kEU3zzEPh?p=2\nhttps://vimeo.com/1234\nhttps://example.org/a.mp4?q=2\nhttps://example.org/b.wav\nhttps://example.org/a.zip");
    expect(rows.map(row => row.kind)).toEqual(["video", "video", "video", "movie", "audio", "file"]);
    expect(videoSource(rows[0]!.url!)?.player).toBe("https://www.youtube-nocookie.com/embed/abcdef12345?start=12");
    expect(videoSource(rows[1]!.url!)?.player).toContain("bvid=BV1kEU3zzEPh&page=2");
    expect(videoSource(new URL("https://youtube.com.example.org/watch?v=abcdef12345"))).toBeNull();
  });

  it("批量下载保留原件，缓存书签封面，失败重试不重复入库", async () => {
    const root = await mkdtemp(join(tmpdir(), "link-queue-"));
    const png = await sharp({ create: { width: 5, height: 3, channels: 3, background: "blue" } }).png().toBuffer();
    const page = Buffer.from('<title>Demo</title><meta property="og:title" content="A &amp; B"><meta property="og:image" content="/image.png">');
    httpsGet.mockImplementation((url: URL, _options: unknown, receive: (stream: Readable) => void) => {
      receive(Object.assign(Readable.from([url.pathname.endsWith(".png") ? png : page]), { statusCode: 200, headers: {} }));
      return new EventEmitter();
    });
    const app = Fastify();
    const saved = new Map<string, Buffer>();
    let saves = 0;
    registerLinkQueue(app, async () => true, {
      root, active: () => "library", folderExists: async id => id === "folder",
      async save(batch, path, name) {
        expect(batch.folderId).toBe("folder");
        saves++;
        saved.set(name, await readFile(path));
        return name.endsWith(".url") ? "bookmark" : "file";
      },
    });
    const base = "/api/admin/links";
    const read = async () => (await app.inject(base)).json<LinkBatch[]>()[0]!;
    try {
      const links = [{ url: "https://1.1.1.1/page", kind: "bookmark" }, { url: "https://1.1.1.1/error", kind: "image" }];
      const post = (profileId: string) => app.inject({ method: "POST", url: base,
        payload: { profileId, folderId: "folder", label: "海岸", links: [...links, links[0]] } });
      expect((await post("wrong")).statusCode).toBe(409);
      const result = await post("library");
      expect(result.statusCode).toBe(202);
      await vi.waitFor(async () => expect((await read()).finished).toBe(true));
      const batch = await read();
      expect(batch.tasks.map(task => task.state)).toEqual(["done", "failed"]);
      expect(saved.get("A & B.url")?.toString()).toContain("URL=https://1.1.1.1/page");
      expect((await app.inject("/api/admin/bookmarks/bookmark.json")).json()).toMatchObject({ title: "A & B", cover: true });
      expect((await app.inject("/api/admin/bookmarks/bookmark.webp")).headers["content-type"]).toBe("image/webp");
      const active = await app.inject({ method: "POST", url: base, payload: {
        profileId: "library", folderId: "folder", label: "海岸", links: [links[1]],
      } });
      expect(active.statusCode).toBe(202);
      const duplicate = await app.inject({ method: "POST", url: base + "/" + batch.id, payload: { action: "retry", index: 1 } });
      expect(duplicate.statusCode).toBe(409);
      const retry = await app.inject({ method: "POST", url: base + "/" + batch.id,
        payload: { action: "retry", index: 1, url: "https://1.1.1.1/new.png" } });
      expect(retry.statusCode).toBe(200);
      await vi.waitFor(async () => expect((await read()).finished).toBe(true));
      expect(saved.get("new.png")).toEqual(png);
      expect(saves).toBe(2);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("取消剩余任务会中止网络读取且不写入文件", async () => {
    const root = await mkdtemp(join(tmpdir(), "link-cancel-"));
    const app = Fastify();
    const save = vi.fn();
    const started = Promise.withResolvers<void>();
    httpsGet.mockImplementation((_url: URL, options: { signal: AbortSignal }) => {
      const request = new EventEmitter();
      options.signal.addEventListener("abort", () => request.emit("error", new Error("aborted")), { once: true });
      started.resolve();
      return request;
    });
    registerLinkQueue(app, async () => true, { root, active: () => "library", folderExists: async () => true, save });
    try {
      const base = "/api/admin/links";
      const result = await app.inject({ method: "POST", url: base, payload: {
        profileId: "library", folderId: null, label: "全部素材",
        links: Array.from({ length: 5 }, (_, i) => ({ kind: "image", url: "https://1.1.1.1/" + i + ".png" })),
      } });
      await started.promise;
      await app.inject({ method: "POST", url: base + "/" + result.json<LinkBatch>().id, payload: { action: "cancel" } });
      await vi.waitFor(async () => {
        const batch = (await app.inject(base)).json<LinkBatch[]>()[0]!;
        expect(batch.finished).toBe(true);
        expect(batch.tasks.every(task => task.state === "canceled")).toBe(true);
      });
      expect(save).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("识别带参数的图片，按规范化网址去重并拒绝非网页协议", () => {
    const rows = parseLinks("https://example.org/a.JPG?x=1\r\nhttps://example.org\nhttps://example.org/\nfile:///tmp/a\nhttps://user@example.org");
    expect(rows.map(row => row.error || row.kind)).toEqual(["image", "bookmark", "重复", "无效网址", "无效网址"]);
  });

  it("保留笔记正文，文件名可在 Windows 使用", async () => {
    const note = noteEntry("海岸: 01", "中文正文\n第二行");
    expect(note.relativePath).toBe("海岸_ 01.txt");
    expect(await note.file?.text()).toBe("中文正文\n第二行");
  });

  it("下载前拦截本机、内网、映射地址和非默认端口", async () => {
    const app = Fastify();
    registerCollectRoutes(app, async () => true);
    try {
      for (const url of ["http://127.1/a", "http://192.168.1.1", "http://[::1]", "http://[::ffff:127.0.0.1]", "https://example.org:8000/a"]) {
        const res = await app.inject({ method: "POST", url: "/api/admin/collect/image", payload: { url } });
        expect(res.statusCode).toBe(422);
        expect(res.json().error).toMatch(/公网|端口/);
      }
    } finally { await app.close(); }
  });
});
