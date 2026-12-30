import { createHash } from "node:crypto";
import { type VaultApplicationService, conversionOptions, type CreatorTask, CreatorInputError } from "./vault/index.js";
import { loadSharp } from "./lib/lazy-sharp.js";
import { buffer } from "node:stream/consumers";
import { bitmapDimensions } from "./format-metadata.js";

// The packaged Sharp build cannot decode BMP. Keep the normal encoder and savings checks.
async function decodeBitmap(bytes: Buffer) {
  const dimensions = bitmapDimensions(bytes, bytes.length);
  if (!dimensions) throw new CreatorInputError("不支持的 BMP 格式或文件不完整");
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const bitmap = await loadImage(bytes);
  const { width, height } = dimensions;
  if (bitmap.width !== width || bitmap.height !== height) throw new CreatorInputError("BMP 尺寸校验失败");
  const canvas = createCanvas(width, height);
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  const sharp = await loadSharp();
  return sharp(canvas.data(), { raw: { width, height, channels: 4 } });
}

export async function convertAsset(vault:VaultApplicationService, task:CreatorTask & {options:Record<string,unknown>}, signal:AbortSignal) {
  const opts = conversionOptions(task.options);
  const automatic = typeof task.options.planId === "string";
  function keepOriginal(reason: string) {
    if (!automatic) throw new CreatorInputError(reason);
    return reason + "，跳过转码并保留原图";
  }
  const asset = await vault.getAssetDetail(task.target);
  if (!asset || asset.is_deleted || asset.content_hash !== task.options.hash) throw new CreatorInputError("原件已变化，需重新入队");
  if (asset.ext===opts.format) return "已是目标格式，保留原图";
  if (Number(asset.size)<opts.minBytes) return "未达到转码大小门槛，保留原图";
  if (asset.ext==="apng" || asset.ext==="gif") return "跳过动态图";
  if (!["jpg","jpeg","png","webp","avif","tif","tiff","bmp"].includes(String(asset.ext))) return "跳过不支持的格式";
  const source = await vault.openMediaStream({assetUid:task.target,role:"admin",kind:"original"});
  try {
    if (source.contentHash !== task.options.hash) throw new CreatorInputError("原件已变化，需重新入队");
    if (source.size>256*1024**2) throw new CreatorInputError("原件超过 256 MiB 转换上限");
    const sharp = await loadSharp();
    const image = asset.ext === "bmp" ? await decodeBitmap(await buffer(source.stream)) : sharp({limitInputPixels:100_000_000});
    if (asset.ext !== "bmp") source.stream.on("error",e=>image.destroy(e)).pipe(image);
    const meta = await image.metadata().catch((error: unknown) => {
      if (error instanceof Error && /exceeds pixel limit/i.test(error.message)) return null;
      throw error;
    });
    if (!meta) return keepOriginal("原图超过 1 亿像素转换上限");
    if ((meta.pages ?? 1)>1 || meta.format==="gif") return "跳过动态图";
    const maxEdge = opts.format === "webp" ? 16383 : 16384;
    if (Math.max(meta.width, meta.height) > maxEdge) {
      return keepOriginal(`图片边长超过 ${opts.format === "webp" ? "WebP" : "AVIF"} 的 ${maxEdge} 像素上限`);
    }
    signal.throwIfAborted();
    const encoded = await image.rotate().toFormat(opts.format,{quality:opts.quality,effort:opts.effort}).toBuffer({resolveWithObject:true})
      .catch((error: unknown) => {
        // Never publish a partially decoded JPEG over the original.
        if (meta.format === "jpeg" && error instanceof Error && /Corrupt JPEG data: premature end of data segment/i.test(error.message)) return null;
        throw error;
      });
    if (!encoded) return keepOriginal("JPEG 数据段提前结束");
    const { data, info } = encoded;
    if (info.size >= source.size || info.size*100 > source.size*(100-opts.minSaving)) return "未达到节省门槛，保留原图";
    if (!info.width || !info.height || (meta.hasAlpha && info.channels < 4)) throw new CreatorInputError("编码校验失败");
    const precomputedSha256 = createHash("sha256").update(data).digest("hex");
    signal.throwIfAborted();
    await vault.publishConversion({
      sourceBuffer:data, precomputedSha256, name:source.name, ext:opts.format, width:info.width, height:info.height,
      sourceUrl:String(asset.source_url ?? ""), sourceDomain:String(asset.source_domain ?? ""),
      folderUids:Array.isArray(asset.folders) ? asset.folders : [], requireFolders:true,
      tags:Array.isArray(asset.tags) ? asset.tags : [], annotation:String(asset.annotation ?? ""),star:Number(asset.star ?? 0),
    },task.target,source.contentHash,opts.replace,task.id);
    return opts.replace ? "已转换原件" : "已另存副本";
  } catch (error) {
    if (error instanceof Error && /unsupported image format|corrupt header|premature end|unexpected end of input/i.test(error.message)) {
      throw new CreatorInputError("无法解码原图，请检查文件格式或完整性");
    }
    throw error;
  } finally {
    source.stream.destroy();
    source.release();
  }
}
