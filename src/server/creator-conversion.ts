import { createHash } from "node:crypto";
import { type VaultApplicationService, conversionOptions, type CreatorTask, CreatorInputError } from "./vault/index.js";
import { loadSharp } from "./lib/lazy-sharp.js";

export async function convertAsset(vault:VaultApplicationService, task:CreatorTask & {options:Record<string,unknown>}, signal:AbortSignal) {
  const opts = conversionOptions(task.options);
  const asset = await vault.getAssetDetail(task.target);
  if (!asset || asset.is_deleted || asset.content_hash !== task.options.hash) throw new CreatorInputError("原件已变化，需重新入队");
  if (asset.ext===opts.format || Number(asset.size)<opts.minBytes) return "跳过同格式或小文件";
  if (!["jpg","jpeg","png","webp","avif","tif","tiff","bmp","gif"].includes(String(asset.ext))) return "跳过不支持的格式";
  const source = await vault.openMediaStream({assetUid:task.target,role:"admin",kind:"original"});
  try {
    if (source.contentHash !== task.options.hash || source.size>256*1024**2) throw new CreatorInputError("原件已变化或超过 256 MiB");
    const sharp = await loadSharp();
    const image = sharp({limitInputPixels:100_000_000});
    source.stream.on("error",e=>image.destroy(e)).pipe(image);
    const meta = await image.metadata();
    if ((meta.pages ?? 1)>1 || meta.format==="gif") return "跳过动态图";
    signal.throwIfAborted();
    const { data, info } = await image.rotate().toFormat(opts.format,{quality:opts.quality,effort:opts.effort}).toBuffer({resolveWithObject:true});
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
  } finally {
    source.stream.destroy();
    source.release();
  }
}
