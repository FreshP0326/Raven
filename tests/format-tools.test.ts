import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import sharp from "sharp";
import { afterEach, expect, it, vi } from "vitest";
import { previewLimits } from "../src/server/design-preview.js";
import { inspectFormatTools, MissingFormatTool, resolveFormatTool } from "../src/server/format-tools.js";
import { renderPreviewJob } from "../src/server/preview-renderers.js";
import { readFormatMetadata } from "../src/server/format-metadata.js";

afterEach(() => vi.unstubAllEnvs());

it("explains missing optional tools without exposing local executable paths", async () => {
  const tools = await inspectFormatTools({ PATH: "" });
  expect(tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "ffmpeg", state: "missing", download: "https://ffmpeg.org/download.html" }),
    expect.objectContaining({ id: "7zip", state: "missing", variable: "RAVEN_7ZIP_PATH" }),
  ]));
  expect(resolveFormatTool("ffmpeg", { RAVEN_FFMPEG_PATH: process.execPath })).toBe(process.execPath);
  expect(() => resolveFormatTool("ffmpeg", { RAVEN_FFMPEG_PATH: "./ffmpeg" })).toThrow(MissingFormatTool);
});

it("keeps built-in previews usable when external tools are absent, including JPEG Live Photos", async () => {
  const dir = await mkdtemp(join(tmpdir(), "format tools "));
  try {
    const sourcePath = join(dir, "object");
    const destinationPath = join(dir, "out.webp");
    vi.stubEnv("RAVEN_FFMPEG_PATH", join(dir, "missing"));
    vi.stubEnv("RAVEN_7ZIP_PATH", join(dir, "missing"));
    const job = { sourcePath, destinationPath, temporaryPath: join(dir, "tmp"), thumbnailPath: null, maxSize: 480, ...previewLimits("package-preview") };
    const jpeg = await sharp({ create: { width: 24, height: 12, channels: 3, background: "blue" } }).jpeg().toBuffer();
    await writeFile(sourcePath, zipSync({ "photo.jpg": jpeg }));
    await expect(renderPreviewJob({ ...job, extension: "rar", renderer: "package-preview" })).rejects.toMatchObject({ tool: "7zip" });
    await expect(renderPreviewJob({ ...job, extension: "mp4", renderer: "video-frame" })).rejects.toMatchObject({ tool: "ffmpeg" });
    await renderPreviewJob({ ...job, extension: ".LIVP", renderer: "package-preview" });
    expect(await sharp(await readFile(destinationPath)).metadata()).toMatchObject({ format: "webp", width: 24 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("reads large PSB dimensions without decoding the composite and ignores truncated headers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "format-metadata-"));
  try {
    const path = join(dir, "object");
    const bytes = Buffer.alloc(26);
    bytes.write("8BPS");
    bytes.writeUInt16BE(2, 4);
    bytes.writeUInt32BE(40000, 14);
    bytes.writeUInt32BE(80000, 18);
    await writeFile(path, bytes);
    expect(await readFormatMetadata(path, "PSB")).toEqual({ width: 80000, height: 40000 });
    await writeFile(path, bytes.subarray(0, 20));
    expect(await readFormatMetadata(path, "psb")).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
