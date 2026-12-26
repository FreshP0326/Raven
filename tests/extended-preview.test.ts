import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { initLibrarySchema } from "../src/server/vault/internal/schema.js";
import { zipSync } from "fflate";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { parseModelFile } from "../src/client/model-formats.js";
import { previewLimits } from "../src/server/design-preview.js";
import { isRenderedPreview, previewCapabilityFor } from "../src/server/media-types.js";
import { renderPreviewJob } from "../src/server/preview-renderers.js";

async function render(ext: string, bytes: Uint8Array) {
  const renderer = previewCapabilityFor(ext);
  if (!isRenderedPreview(renderer)) throw new Error(ext);
  const root = await mkdtemp(join(tmpdir(), "extended-preview-"));
  const sourcePath = join(root, "object");
  const destinationPath = join(root, "preview.webp");
  try {
    await writeFile(sourcePath, bytes);
    await renderPreviewJob({
      sourcePath, destinationPath, renderer, extension: ext, thumbnailPath: null,
      temporaryPath: join(root, "tmp"), maxSize: 480, ...previewLimits(renderer),
    });
    return sharp(await readFile(destinationPath));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("extended format previews", () => {
  it("selects the merged canvas over layers, and embedded covers over unrelated assets", async () => {
    const image = await sharp({ create: { width: 123, height: 57, channels: 3, background: "blue" } }).png().toBuffer();
    const small = await sharp(image).resize(10).png().toBuffer();
    for (const [ext, name] of [["kra", "mergedimage.png"], ["procreate", "QuickLook/Thumbnail.png"], ["sketch", "previews/preview.png"], ["epub", "OEBPS/images/cover.png"]]) {
      const out = await render(ext, zipSync({ "other.png": small, [name]: image }));
      expect(await out.metadata()).toMatchObject({ format: "webp", width: 123, height: 57 });
    }
    expect(await (await render("tif", await sharp(image).tiff().toBuffer())).metadata()).toMatchObject({ width: 123, height: 57 });
  });

  it("renders readable pixels for text, an Office document and an archive with no image", async () => {
    for (const [ext, bytes] of [
      ["json", Buffer.from('{"title":"Hello World"}')],
      ["docx", zipSync({ "word/document.xml": Buffer.from("<w:p><w:t>Hello World</w:t></w:p>") })],
      ["zip", zipSync({ "Hello World.txt": Buffer.from("sample") })],
    ] as const) {
      const out = await render(ext, bytes);
      const stats = await out.stats();
      expect(stats.channels[0].max).toBeGreaterThan(100);
      expect(stats.channels[0].min).toBeLessThan(10);
    }
  });

  it("reads the saved Blender thumbnail without loading a scene", async () => {
    const block = Buffer.alloc(12 + 24 + 8 + 8);
    block.write("BLENDER-v400TEST");
    block.writeUInt32LE(16, 16);
    block.writeUInt32LE(2, 36);
    block.writeUInt32LE(1, 40);
    block.fill(255, 44);
    expect(await (await render("blend", block)).metadata()).toMatchObject({ width: 2, height: 1 });
  });

  it("repairs old Vault classifications without changing an unknown asset", () => {
    const db = new Database(":memory:");
    try {
      initLibrarySchema(db);
      db.exec("DELETE FROM meta WHERE key='extended_formats_v1'");
      db.prepare("INSERT INTO blobs(content_hash, size, created_seq, created_at) VALUES (?, 10, 1, 1)").run("a".repeat(64));
      const insert = db.prepare(`INSERT INTO assets(uid, blob_id, name, name_norm, ext, btime, mtime, modification_time, random_key, created_at)
        VALUES (?, 1, 'test', 'test', ?, 1, 1, 1, 1, 1)`);
      for (const ext of ["kra", "stl", "mp4", "unknown"]) insert.run(ext, ext);
      initLibrarySchema(db);
      expect(db.prepare("SELECT media_type FROM assets ORDER BY rowid_pk").pluck().all()).toEqual(["design", "model3d", "video", "image"]);
    } finally {
      db.close();
    }
  });

  it("does not treat an invalid ZIP as an image", async () => {
    await expect(render("kra", Buffer.from("invalid"))).rejects.toThrow();
  });

  it("loads a triangle mesh and point cloud into Three.js", async () => {
    const stl = "solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid test";
    const encode = (text: string) => new TextEncoder().encode(text).buffer;
    expect(await parseModelFile("stl", encode(stl))).toMatchObject({ isMesh: true, geometry: { attributes: { position: { count: 3 } } } });
    expect(await parseModelFile("xyz", encode("0 0 0\n1 1 1"))).toMatchObject({ isPoints: true, geometry: { attributes: { position: { count: 2 } } } });
  });
});
