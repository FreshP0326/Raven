import Database from "better-sqlite3";
import { createReadStream, createWriteStream } from "node:fs";
import { open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createCanvas, ImageData as CanvasImageData } from "@napi-rs/canvas";
import { initializeCanvas, readPsd } from "ag-psd";
import sharp from "sharp";
import { extname } from "node:path";
import { resolveFormatTool } from "./format-tools.js";
import { normalizeExtension, workerPluginFor, type WorkerPlugin, type PreviewRenderer } from "./media-types.js";
import { imageParsers } from "./extended-preview.js";

initializeCanvas(
  (width, height) => createCanvas(width, height) as unknown as HTMLCanvasElement,
  (width, height) => new CanvasImageData(width, height) as unknown as ImageData,
);

export interface PreviewRenderJob {
  renderer: PreviewRenderer;
  sourcePath: string;
  extension?: string;
  thumbnailPath: string | null;
  destinationPath: string;
  temporaryPath: string;
  maxSize: number;
  maxPixels: number;
  maxSourceBytes: number;
  maxEmbeddedBytes: number;
}

async function encodeImage(input: Buffer | { data: Buffer; width: number; height: number; channels: 4 }, job: PreviewRenderJob): Promise<void> {
  const image = "channels" in input
    ? sharp(input.data, { raw: { width: input.width, height: input.height, channels: input.channels }, limitInputPixels: job.maxPixels })
    : sharp(input, { failOn: "error", limitInputPixels: job.maxPixels });
  const metadata = await image.metadata();
  if (!metadata.width || !metadata.height || metadata.width * metadata.height > job.maxPixels) throw new Error("预览图像尺寸超出限制");
  await image
    .resize({ width: job.maxSize, height: job.maxSize, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82, effort: 4 })
    .toFile(job.temporaryPath);
  await rename(job.temporaryPath, job.destinationPath);
}

async function renderPsd(job: PreviewRenderJob): Promise<void> {
  const bytes = await readFile(job.sourcePath);
  // Reject oversized canvases before the decoder allocates the composite.
  if (bytes.length >= 26 && bytes.readUInt32BE(14) * bytes.readUInt32BE(18) > job.maxPixels) {
    throw new Error("PSD 画布尺寸超出限制");
  }
  const psd = readPsd(bytes, {
    useImageData: true,
    skipLayerImageData: true,
    skipThumbnail: true,
    skipLinkedFilesData: true,
    totalMemoryLimit: 512 * 1024 * 1024,
  });
  if (psd.width * psd.height > job.maxPixels) throw new Error("PSD 画布尺寸超出限制");
  if ((psd.bitsPerChannel ?? 8) !== 8) throw new Error("暂不支持非 8 位 PSD 合成预览");
  const imageData = psd.imageData;
  if (!imageData) throw new Error("PSD 不包含可用的合成画面");
  const raw = Buffer.from(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength);
  await encodeImage({ data: raw, width: imageData.width, height: imageData.height, channels: 4 }, job);
}

async function findSqliteOffset(path: string): Promise<number> {
  const marker = Buffer.from("SQLite format 3\0", "binary");
  const handle = await open(path, "r");
  try {
    const chunkSize = 1024 * 1024;
    const buffer = Buffer.allocUnsafe(chunkSize);
    let position = 0;
    let overlap = Buffer.alloc(0);
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, chunkSize, position);
      if (bytesRead === 0) break;
      const combined = overlap.length > 0 ? Buffer.concat([overlap, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      const found = combined.indexOf(marker);
      if (found >= 0) return position - overlap.length + found;
      overlap = Buffer.from(combined.subarray(Math.max(0, combined.length - marker.length + 1)));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  throw new Error("CLIP 文件不包含可识别的 SQLite 数据");
}

async function renderClip(job: PreviewRenderJob): Promise<void> {
  const sqliteOffset = await findSqliteOffset(job.sourcePath);
  const sqlitePath = `${job.temporaryPath}.sqlite`;
  await rm(sqlitePath, { force: true }).catch(() => undefined);
  try {
    await pipeline(createReadStream(job.sourcePath, { start: sqliteOffset }), createWriteStream(sqlitePath, { flags: "wx" }));
    const database = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    let image: Buffer;
    try {
      const table = database.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='CanvasPreview'").get() as { found: number } | undefined;
      if (!table) throw new Error("CLIP 文件没有内嵌预览表");
      const row = database.prepare("SELECT ImageData FROM CanvasPreview LIMIT 1").get() as { ImageData?: Buffer | Uint8Array } | undefined;
      if (!row?.ImageData) throw new Error("CLIP 文件没有内嵌预览图");
      image = Buffer.from(row.ImageData);
    } finally {
      database.close();
    }
    if (image.length > job.maxEmbeddedBytes) throw new Error("CLIP 内嵌预览超过处理上限");
    const embedded = await sharp(image, { failOn: "error", limitInputPixels: job.maxPixels }).metadata();
    if (!embedded.width || !embedded.height) throw new Error("CLIP 内嵌预览无效");
    if (job.thumbnailPath) {
      try {
        const thumbnail = await sharp(job.thumbnailPath, { failOn: "error" }).metadata();
        if ((thumbnail.width ?? 0) * (thumbnail.height ?? 0) >= embedded.width * embedded.height) {
          throw new Error("CLIP 内嵌预览不大于 Eagle 缩略图");
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes("不大于")) throw error;
      }
    }
    await encodeImage(image, job);
  } finally {
    await rm(sqlitePath, { force: true }).catch(() => undefined);
  }
}

async function renderPdf(job: PreviewRenderJob): Promise<void> {
  const bytes = new Uint8Array(await readFile(job.sourcePath));
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes });
  const document = await task.promise;
  try {
    const page = await document.getPage(1);
    const base = page.getViewport({ scale: 1 });
    if (base.width * base.height > job.maxPixels) throw new Error("PDF 页面尺寸超出限制");
    const scale = Math.min(1, job.maxSize / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
    const context = canvas.getContext("2d");
    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      canvasContext: context as unknown as CanvasRenderingContext2D,
      viewport,
    }).promise;
    const output = await canvas.encode("webp", 82);
    await writeFile(job.temporaryPath, output);
    await rename(job.temporaryPath, job.destinationPath);
  } finally {
    await task.destroy();
  }
}

export interface ParserContext extends PreviewRenderJob {
  extension: string;
  executable: () => string;
}

type Parser = (job: ParserContext) => Promise<Buffer | void>;

// Parsers can return encoded image bytes or write the final WebP directly.
const parsers = {
  photoshop: renderPsd,
  clip: renderClip,
  pdf: renderPdf,
  illustrator: renderPdf,
  ...imageParsers,
} satisfies Record<WorkerPlugin["id"], Parser>;

export async function renderPreviewJob(job: PreviewRenderJob): Promise<void> {
  const extension = normalizeExtension(job.extension ?? extname(job.sourcePath));
  const selected = workerPluginFor(extension);
  if (!selected || selected.renderer !== job.renderer) {
    throw new Error("没有匹配的文件解析器");
  }
  const { plugin } = selected;
  const executable = () => {
    const tool = plugin.tool ?? plugin.conditionalTool;
    if (!tool) throw new Error("解析器未声明外部工具");
    return resolveFormatTool(tool);
  };
  await rm(job.temporaryPath, { force: true }).catch(() => undefined);
  try {
    if (!plugin.streaming && (await stat(job.sourcePath)).size > job.maxSourceBytes) {
      throw new Error("预览源文件过大");
    }
    const image = await parsers[plugin.id]({ ...job, extension, executable });
    if (image) await encodeImage(image, job);
  } catch (error) {
    await rm(job.temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
