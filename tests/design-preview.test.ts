import Database from "better-sqlite3";
import Fastify from "fastify";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { writePsdBuffer } from "ag-psd";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buffer } from "node:stream/consumers";
import { VaultApplicationService } from "../src/server/vault/index.js";
import { ViewerDatabase } from "../src/server/db.js";
import { DesignPreviewService } from "../src/server/design-preview.js";
import { renderPreviewJob } from "../src/server/preview-renderers.js";
import { MediaService } from "../src/server/media.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function waitForReady(service: DesignPreviewService, id: string): Promise<ReturnType<DesignPreviewService["status"]>> {
  const started = Date.now();
  while (true) {
    const status = service.status(id);
    if (["ready", "fallback", "failed"].includes(status.state)) return status;
    if (Date.now() - started > 5_000) throw new Error("Timed out waiting for preview");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function minimalPdf(): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 120] /Contents 4 0 R >>",
    "<< /Length 29 >>\nstream\n1 0 0 rg 0 0 200 120 re f\nendstream",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

describe("DesignPreviewService", () => {
  it("serves PSD and CLIP thumbnails without Eagle sidecars and from extensionless Vault objects", async () => {
    const base = join(tmpdir(), `design-media-${Date.now()}-${Math.random()}`);
    roots.push(base);
    const root = join(base, "test.library");
    await mkdir(root, { recursive: true });
    const width = 600;
    const height = 300;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    const psd = writePsdBuffer({ width, height, imageData: { data, width, height } });
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE CanvasPreview(ImageData BLOB)");
    sqlite.prepare("INSERT INTO CanvasPreview VALUES (?)").run(await sharp({ create: { width, height, channels: 3, background: "red" } }).png().toBuffer());
    const clip = Buffer.concat([Buffer.from("CSFCHUNK"), sqlite.serialize()]);
    sqlite.close();

    const db = new ViewerDatabase(join(base, "test.sqlite"));
    const media = new MediaService(db, () => root, join(base, "cache"), 2048);
    const app = Fastify();
    app.get<{ Params: { id: string } }>("/:id", (request, reply) => media.send("thumbnail", request.params.id, request, reply));
    const vault = new VaultApplicationService({ backupsParentDir: join(base, "backups"), bypassFreeSpaceCheck: true });
    await vault.mount(join(base, "test.vault"));
    try {
      for (const [ext, bytes] of [["psd", psd], ["clip", clip]] as const) {
        const id = `TEST100${ext}`;
        const dir = join(root, "images", `${id}.info`);
        await mkdir(dir, { recursive: true });
        const sourcePath = join(dir, `art.${ext}`);
        await writeFile(sourcePath, bytes);
        db.upsertItems([{ id, name: "art", ext, width, height, size: bytes.length, modificationTime: Date.now() }]);
        const url = `/${id}${ext === "psd" ? "?width=240" : ""}`;
        expect((await app.inject({ url })).statusCode).toBe(202);
        await waitForReady(media.designPreviews, id);
        expect(await media.thumbnailStatus(id)).toMatchObject({ state: "ready" });
        const response = await app.inject({ url });
        expect(response.statusCode).toBe(200);
        expect(await sharp(response.rawPayload).metadata()).toMatchObject({ format: "webp", width: ext === "psd" ? 240 : 400 });

        const { assetUid } = await vault.importFile({ sourcePath, name: "art", ext });
        await Promise.all((["thumb", "preview", "original"] as const).map(async (kind) => {
          const leased = await vault.openMediaStream({ assetUid, kind, role: "admin" });
          const body = await buffer(leased.stream);
          if (kind === "original") expect(body.equals(bytes)).toBe(true);
          else expect(await sharp(body).metadata()).toMatchObject({ format: "webp", width: kind === "thumb" ? 480 : width });
        }));
      }
      const damaged = join(base, "bad.clip");
      await writeFile(damaged, "invalid document");
      const { assetUid } = await vault.importFile({ sourcePath: damaged, name: "bad", ext: "clip" });
      await expect(vault.openMediaStream({ assetUid, kind: "thumb", role: "admin" })).rejects.toMatchObject({ statusCode: 422 });
    } finally {
      await vault.safeEject();
      await app.close();
      await media.designPreviews.close();
      db.close();
    }
  }, 20_000);

  it("allows a busy preview request to be prepared again after queue capacity is available", async () => {
    const base = join(tmpdir(), `raven-preview-queue-${Date.now()}-${Math.random()}`);
    const root = join(base, "Queue.library");
    const cacheDir = join(base, "viewer-cache");
    roots.push(base);
    await mkdir(root, { recursive: true });
    const db = new ViewerDatabase(join(base, "viewer.sqlite"));
    const ids = ["PDF100", "PDF200", "PDF300"];
    for (const id of ids) {
      const itemDir = join(root, "images", `${id}.info`);
      await mkdir(itemDir, { recursive: true });
      await writeFile(join(itemDir, `${id}.pdf`), minimalPdf());
      db.upsertItems([{ id, name: id, ext: "pdf", size: 1_024, width: 200, height: 120, modificationTime: 100 }]);
    }

    const service = new DesignPreviewService(db, () => root, cacheDir, 2048, 1, (id, thumb, original) => db.updatePaths(id, thumb, original));
    let releaseRun = (): void => undefined;
    const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
    type RunJob = { render: { destinationPath: string } };
    vi.spyOn(service as unknown as { run(job: RunJob): Promise<void> }, "run").mockImplementation(async (job) => {
      await runGate;
      await writeFile(job.render.destinationPath, Buffer.from("preview"));
    });

    try {
      expect((await service.prepare("PDF100")).state).toBe("queued");
      expect((await service.prepare("PDF200")).state).toBe("queued");
      expect((await service.prepare("PDF300")).state).toBe("busy");
      expect(service.status("PDF300").state).toBe("idle");

      releaseRun();
      await waitForReady(service, "PDF100");
      await waitForReady(service, "PDF200");
      expect((await service.prepare("PDF300")).state).toBe("queued");
      expect((await waitForReady(service, "PDF300")).state).toBe("ready");
    } finally {
      await service.close();
      db.close();
    }
  });

  it("extracts only the embedded CLIP preview and leaves the library source unchanged", async () => {
    const base = join(tmpdir(), `raven-clip-${Date.now()}-${Math.random()}`);
    const root = join(base, "Example.library");
    roots.push(base);
    const itemDir = join(root, "images", "CLIP100.info");
    const cacheDir = join(base, "viewer-cache");
    await mkdir(itemDir, { recursive: true });
    const embedded = await sharp({ create: { width: 64, height: 48, channels: 4, background: "#b34d72" } }).png().toBuffer();
    const thumbnail = await sharp({ create: { width: 8, height: 6, channels: 4, background: "#333333" } }).png().toBuffer();
    await writeFile(join(itemDir, "art_thumbnail.png"), thumbnail);

    const sqlitePath = join(base, "fixture.sqlite");
    const sqlite = new Database(sqlitePath);
    sqlite.exec("CREATE TABLE CanvasPreview(ImageData BLOB NOT NULL)");
    sqlite.prepare("INSERT INTO CanvasPreview(ImageData) VALUES(?)").run(embedded);
    sqlite.close();
    const clipPath = join(itemDir, "art.clip");
    await writeFile(clipPath, Buffer.concat([Buffer.from("CLIP-STUDIO-PREFIX"), await readFile(sqlitePath)]));
    const sourceBefore = await stat(clipPath);

    const db = new ViewerDatabase(join(base, "viewer.sqlite"));
    db.upsertItems([{ id: "CLIP100", name: "art", ext: "clip", size: sourceBefore.size, width: 64, height: 48, modificationTime: Date.now() + 1_000 }]);
    const service = new DesignPreviewService(db, () => root, cacheDir, 2048, 8, (id, thumb, original) => db.updatePaths(id, thumb, original));
    const initial = await service.prepare("CLIP100");
    expect(initial.state).toBe("queued");
    const result = await waitForReady(service, "CLIP100");
    expect(result).toMatchObject({ state: "ready", renderer: "clip-embedded" });
    const cache = db.getMediaCache("CLIP100", "preview");
    expect(cache).not.toBeNull();
    const output = await sharp(await readFile(join(cacheDir, cache?.relativePath ?? "missing"))).metadata();
    expect(output).toMatchObject({ format: "webp", width: 64, height: 48 });
    const app = Fastify();
    const media = new MediaService(db, () => root, cacheDir, 2048);
    app.get("/preview", (request, reply) => media.send("preview", "CLIP100", request, reply));
    try {
      const response = await app.inject({ method: "GET", url: "/preview" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("image/webp");
    } finally {
      await app.close();
      await service.close();
      db.close();
    }
    const sourceAfter = await stat(clipPath);
    expect(sourceAfter.size).toBe(sourceBefore.size);
    expect(sourceAfter.mtimeMs).toBe(sourceBefore.mtimeMs);
  });

  it("renders PSD composite data and the first PDF page into Viewer WebP files", async () => {
    const base = join(tmpdir(), `raven-render-${Date.now()}-${Math.random()}`);
    roots.push(base);
    await mkdir(base, { recursive: true });
    const pixels = new Uint8ClampedArray(40 * 30 * 4);
    for (let index = 0; index < pixels.length; index += 4) {
      pixels[index] = 32;
      pixels[index + 1] = 120;
      pixels[index + 2] = 210;
      pixels[index + 3] = 255;
    }
    const psdSource = join(base, "sample.psd");
    await writeFile(psdSource, writePsdBuffer({ width: 40, height: 30, imageData: { data: pixels, width: 40, height: 30 } }));
    const pdfSource = join(base, "sample.pdf");
    await writeFile(pdfSource, minimalPdf());

    for (const [renderer, source, name] of [["psd-composite", psdSource, "psd"], ["pdf-page", pdfSource, "pdf"]] as const) {
      const destinationPath = join(base, `${name}.webp`);
      await renderPreviewJob({
        renderer,
        sourcePath: source,
        thumbnailPath: null,
        destinationPath,
        temporaryPath: `${destinationPath}.tmp`,
        maxSize: 2048,
        maxPixels: 100_000_000,
        maxSourceBytes: 256 * 1024 ** 2,
        maxEmbeddedBytes: 32 * 1024 ** 2,
      });
      const output = await sharp(await readFile(destinationPath)).metadata();
      expect(output.format).toBe("webp");
      expect(output.width).toBeGreaterThan(0);
      expect(output.height).toBeGreaterThan(0);
    }
  });
});
