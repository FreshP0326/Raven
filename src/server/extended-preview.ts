import { execFile } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { createCanvas } from "@napi-rs/canvas";
import exifr from "exifr";
import sharp from "sharp";
import { openPromise, type Entry } from "yauzl";
import type { ParserContext } from "./preview-renderers.js";

// Render user text as pixels. Markup, links and scripts are never executed.
async function textPage(text: string): Promise<Buffer> {
  const canvas = createCanvas(1200, 1500);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#fff";
  ctx.font = '28px Consolas, "Microsoft YaHei", "DejaVu Sans", sans-serif';
  let y = 58;
  for (const line of text.replace(/\t/g, "    ").split(/\r?\n/)) {
    const chars = Array.from(line.slice(0, 2400));
    do {
      let count = Math.min(chars.length, 68);
      while (count > 1 && ctx.measureText(chars.slice(0, count).join("")).width > 1110) count -= 4;
      ctx.fillText(chars.splice(0, Math.max(1, count)).join(""), 42, y);
      y += 40;
      if (y >= 1480) return canvas.encode("png");
    } while (chars.length);
  }
  return canvas.encode("png");
}

async function readText(path: string, ext: string) {
  const file = await open(path, "r");
  try {
    const { buffer: bytes, bytesRead } = await file.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" : "utf-8";
    let text = new TextDecoder(encoding).decode(bytes.subarray(0, bytesRead));
    if (ext === "json") {
      try { text = JSON.stringify(JSON.parse(text), null, 2).slice(0, 65536); } catch { /* Partial JSON is still readable. */ }
    }
    return textPage(text);
  } finally {
    await file.close();
  }
}

const covers = [
  /^(mergedimage\.png|QuickLook\/Thumbnail\.png|previews\/preview\.png|preview\.jpg|thumbnail\.png)$/i,
  /(^|\/)(cover|thumbnail|preview|icon|appicon[^/]*)\.(png|jpe?g|webp)$/i,
  /\.(jpe?g|png|webp|avif|heic)$/i,
];
const officeText = /^(word\/document|ppt\/slides\/slide1|xl\/sharedStrings|xl\/worksheets\/sheet1)\.xml$/i;

async function archiveListing(job: ParserContext) {
  const { stdout } = await promisify(execFile)(job.executable(), ["l", "-ba", "-sccUTF-8", "-p-", "--", job.sourcePath], {
    windowsHide: true, timeout: 10000, maxBuffer: 2 ** 21,
  });
  if (!stdout.trim()) throw new Error("无法读取压缩包目录");
  return textPage(stdout.slice(0, 65536));
}

async function packagePreview(job: ParserContext): Promise<Buffer> {
  const ext = job.extension;
  const zip = await openPromise(job.sourcePath, { autoClose: false });
  try {
    const names: string[] = [];
    let cover: Entry | undefined;
    let best = covers.length;
    let document: Entry | undefined;
    if (zip.entryCount > 50000) throw new Error("压缩包目录过大");
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (name.endsWith("/") || name.startsWith("__MACOSX/")) continue;
      if (names.length < 40) names.push(name.slice(0, 180));
      if (entry.isEncrypted() || entry.uncompressedSize > job.maxEmbeddedBytes || entry.compressedSize > job.maxEmbeddedBytes) continue;
      if (officeText.test(name) && entry.uncompressedSize <= 2 ** 21 && (!document || /sharedStrings/i.test(name))) document = entry;
      const score = covers.findIndex((pattern) => pattern.test(name));
      if (score >= 0 && score < best) {
        best = score;
        cover = entry;
      }
    }
    if (document && best > 1) {
      const xml = (await buffer(await zip.openReadStreamPromise(document))).toString("utf8");
      const text = xml.replace(/<\/(?:w:p|a:p|si|row)>/gi, "\n").replace(/<[^<>]*>/g, "")
        .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").trim();
      if (text) return textPage(text.slice(0, 65536));
    }
    if (cover) {
      const image = await buffer(await zip.openReadStreamPromise(cover));
      if (ext === "livp" && /\.heic$/i.test(cover.fileName)) return decodeFrame(job, "heic", image);
      return image;
    }
    if (["zip", "apk", "ipa", "epub", "lottie"].includes(ext) && names.length) return textPage(names.join("\n"));
    throw new Error("文件中没有可用的内嵌预览");
  } finally {
    zip.close();
  }
}

const demuxers: Record<string, string> = {
  tga: "image2pipe", dds: "dds_pipe", exr: "exr_pipe", hdr: "hdr_pipe", iff: "iff",
  heic: "mov", heif: "mov", hif: "mov", jxl: "jpegxl_pipe", ico: "ico",
};

async function decodeFrame(job: ParserContext, ext: string, input?: Buffer) {
  const format = demuxers[ext];
  if (!format) throw new Error("不支持此图像编码");
  const size = Math.min(4096, job.maxSize);
  const args = [
    "-nostdin", "-v", "error", "-protocol_whitelist", input ? "pipe" : "file",
    "-f", format, ...(ext === "tga" ? ["-c:v", "targa"] : []),
    "-max_pixels", String(job.maxPixels), "-threads", "2", "-i", input ? "pipe:0" : job.sourcePath,
    "-frames:v", "1", "-vf", "scale=w='min(iw," + size + ")':h='min(ih," + size + ")':force_original_aspect_ratio=decrease",
    "-f", "image2pipe", "-c:v", "png", "pipe:1",
  ];
  const result = promisify(execFile)(job.executable(), args, {
    windowsHide: true, timeout: 20000, encoding: "buffer", maxBuffer: job.maxEmbeddedBytes,
  });
  if (input) {
    result.child.stdin?.on("error", () => undefined);
    result.child.stdin?.end(input);
  }
  return (await result).stdout;
}

async function videoFrame(job: ParserContext): Promise<Buffer> {
  const { stdout } = await promisify(execFile)(job.executable(), [
    "-nostdin", "-v", "error", "-protocol_whitelist", "file",
    "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv,ogg,rm,asf,mpegvideo",
    "-threads", "2", "-i", job.sourcePath, "-frames:v", "1", "-vf", "scale=480:480:force_original_aspect_ratio=decrease",
    "-f", "image2pipe", "-c:v", "png", "pipe:1",
  ], { windowsHide: true, timeout: 10000, encoding: "buffer", maxBuffer: 2 ** 21 });
  return stdout;
}

// Legacy Blender headers store a small, bottom-up RGBA TEST block after REND.
async function blenderThumbnail(job: ParserContext): Promise<Buffer> {
  const file = await open(job.sourcePath, "r");
  try {
    const header = Buffer.alloc(32);
    await file.read(header, 0, 12, 0);
    if (!header.subarray(0, 7).equals(Buffer.from("BLENDER"))) throw new Error("不支持的 Blender 文件头");
    const blockSize = header[7] === 45 ? 24 : 20;
    const integer = header[8] === 118 ? header.readUInt32LE.bind(header) : header.readUInt32BE.bind(header);
    let pos = 12;
    for (let n = 0; n < 256; n++) {
      if ((await file.read(header, 0, blockSize + 8, pos)).bytesRead < blockSize + 8) break;
      const tag = header.toString("ascii", 0, 4);
      const size = integer(4);
      if (tag === "TEST") {
        const width = integer(blockSize);
        const height = integer(blockSize + 4);
        if (size > job.maxEmbeddedBytes || !width || !height || size !== width * height * 4 + 8) break;
        const pixels = Buffer.alloc(size - 8);
        if ((await file.read(pixels, 0, pixels.length, pos + blockSize + 8)).bytesRead !== pixels.length) break;
        return sharp(pixels, { raw: { width, height, channels: 4 } }).flip().png().toBuffer();
      }
      if (tag !== "REND") break;
      pos += blockSize + size;
    }
    throw new Error("没有可用的 Blender 缩略图");
  } finally {
    await file.close();
  }
}

async function raster(job: ParserContext) {
  return sharp(job.sourcePath, { limitInputPixels: job.maxPixels }).rotate()
    .resize(job.maxSize, job.maxSize, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
}

async function raw(job: ParserContext) {
  const thumbnail = await exifr.thumbnail(job.sourcePath).catch(() => undefined);
  if (thumbnail?.length && thumbnail.length <= job.maxEmbeddedBytes) return Buffer.from(thumbnail);
  return raster(job);
}

async function base64(job: ParserContext) {
  if ((await stat(job.sourcePath)).size > job.maxEmbeddedBytes) throw new Error("Base64 图像过大");
  return Buffer.from((await readFile(job.sourcePath, "utf8")).replace(/^data:image\/[^,]+,/i, ""), "base64");
}

async function indesign(job: ParserContext) {
  const bytes = await readFile(job.sourcePath);
  const start = bytes.indexOf("<xmpGImg:image>");
  const end = bytes.indexOf("</xmpGImg:image>", start + 15);
  if (start < 0 || end <= start || end - start > job.maxEmbeddedBytes) throw new Error("没有可用的 XMP 预览");
  return Buffer.from(bytes.toString("ascii", start + 15, end).replaceAll("&#xA;", ""), "base64");
}

async function eps(job: ParserContext) {
  // DOS EPS can carry a TIFF preview. Never execute PostScript.
  const bytes = await readFile(job.sourcePath);
  if (bytes.length >= 30 && bytes.readUInt32LE(0) === 0xc6d3d0c5) {
    const offset = bytes.readUInt32LE(20);
    const length = bytes.readUInt32LE(24);
    if (length && length <= job.maxEmbeddedBytes && offset + length <= bytes.length) return bytes.subarray(offset, offset + length);
  }
  throw new Error("EPS 未包含 TIFF 预览");
}

async function icns(job: ParserContext) {
  const bytes = await readFile(job.sourcePath);
  let best: Buffer | undefined;
  for (let offset = 8; offset + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > bytes.length) break;
    const icon = bytes.subarray(offset + 8, offset + length);
    if (icon.length > (best?.length ?? 0) && icon.subarray(1, 4).toString() === "PNG") best = icon;
    offset += length;
  }
  if (best) return best;
  return raster(job);
}

export const imageParsers = {
  archive: archiveListing,
  "design-package": packagePreview,
  "document-package": packagePreview,
  "live-photo": packagePreview,
  lottie: packagePreview,
  zip: packagePreview,
  blender: blenderThumbnail,
  video: videoFrame,
  text: (job: ParserContext) => readText(job.sourcePath, job.extension),
  "ffmpeg-image": (job: ParserContext) => decodeFrame(job, job.extension),
  raster, raw, base64, indesign, eps, icns,
};
