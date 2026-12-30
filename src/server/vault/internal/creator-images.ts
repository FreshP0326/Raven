import type Database from "better-sqlite3";
import { loadSharp } from "../../lib/lazy-sharp.js";
import { createHash } from "node:crypto";
import type { ReadStream } from "node:fs";

type Db = Database.Database;
export type ImageVersion = {
  thumbnail?: Buffer;
  width: number; height: number; pixels: Buffer; light: number; lossless: boolean; size: number;
};

export async function imageVersion(input: string | Buffer | ReadStream, size: number, withThumbnail = false) {
  const sharp = await loadSharp();
  const options = {limitInputPixels:100_000_000};
  const isStream = typeof input !== "string" && !Buffer.isBuffer(input);
  const image = isStream ? sharp(options) : sharp(input, options);
  if (isStream) input.on("error", error => image.destroy(error)).pipe(image);
  const meta = await image.metadata();
  if (!meta.width || !meta.height || (meta.pages ?? 1) !== 1 || meta.format === "gif") return;
  // A clone of a file-backed pipeline can decode the original twice. Share a
  // bounded, auto-oriented raw raster between the signature and WebP encoders.
  const raster = withThumbnail ? await image.rotate()
    .resize(480, 480, { fit: "inside", withoutEnlargement: true })
    .toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true }) : null;
  const base = raster ? sharp(raster.data, { raw: raster.info }) : image.rotate();
  const [pixels, thumbnail] = await Promise.all([
    (raster ? base.clone() : base).resize(32, 32, { fit: "fill" }).toColourspace("srgb").ensureAlpha().raw().toBuffer(),
    raster ? base.webp({ quality: 74, effort: 1, smartSubsample: true }).toBuffer().catch(() => undefined) : undefined,
  ]);
  const light = Math.round(pixels.reduce((sum,v) => sum+v,0)/pixels.length);
  const rotated = (meta.orientation ?? 1) >= 5;
  return { width: rotated ? meta.height : meta.width, height: rotated ? meta.width : meta.height,
    lossless: meta.format === "png", size, pixels, light, thumbnail };
}

export async function fingerprintOriginal(stream: ReadStream, size: number) {
  const hash = createHash("md5");
  stream.on("data", chunk => hash.update(chunk));
  const image = await imageVersion(stream,size);
  return { md5:hash.digest("hex"), image };
}

export function indexImage(db: Db, asset: number, blob: number, md5: string, image?: ImageVersion) {
  db.prepare(`INSERT OR REPLACE INTO creator_image_signatures(asset_id,blob_id,md5,light,pixels,width,height,lossless)
    VALUES (?,?,?,?,?,?,?,?)`).run(asset,blob,md5,image?.light ?? null,image?.pixels ?? null,
      image?.width ?? 0,image?.height ?? 0,Number(image?.lossless ?? false));
}

// Compare both the whole image and local differences. Reject flat fields, alternate
// drawings and crops even when a coarse perceptual hash would group them.
export function sameImage(a: Buffer, b: Buffer) {
  if (a.length !== b.length || a.length !== 4096) return false;
  let difference = 0, contrast = 0;
  for (let i=0;i<a.length;i++) {
    const delta = Math.abs(a[i]-b[i]);
    if (delta > 24 || (i%4 === 3 && delta > 2)) return false;
    difference += delta;
    if (i>=4) contrast += Math.abs(a[i]-a[i-4]);
  }
  return contrast > a.length*3 && difference <= a.length*1.5;
}

// Verify a potential match at higher resolution before linking or replacing it.
// A small changed signature, watermark or facial feature should remain separate.
export async function verifyVersion(original: ReadStream, incoming: string) {
  const sharp = await loadSharp();
  const options = {limitInputPixels:100_000_000};
  const current = sharp(options);
  original.on("error", error=>current.destroy(error)).pipe(current);
  const [a,b] = await Promise.all([current,sharp(incoming,options)].map(image=>
    image.rotate().resize(192,192,{fit:"fill"}).toColourspace("srgb").ensureAlpha().raw().toBuffer()));
  let total = 0;
  for (let i=0;i<a.length;i++) {
    const delta = Math.abs(a[i]-b[i]);
    if (delta>60 || (i%4===3 && delta>4)) return false;
    total+=delta;
  }
  return total<=a.length*2.5;
}

export function findVersion(db: Db, creator: string, image: ImageVersion, key: string) {
  const rows = db.prepare(`SELECT a.uid, a.rowid_pk id, a.size, b.content_hash version, s.width,s.height,s.pixels,s.lossless,
      EXISTS(SELECT 1 FROM import_requests i WHERE i.asset_id=a.rowid_pk AND i.request_key LIKE 'creator-sync:%') managed
    FROM asset_creators ac INDEXED BY creator_assets
    CROSS JOIN creator_image_signatures s ON s.asset_id=ac.asset_id
    CROSS JOIN assets a ON a.rowid_pk=s.asset_id AND a.blob_id=s.blob_id
    CROSS JOIN blobs b ON b.id=a.blob_id
    WHERE ac.creator_id=? AND a.is_deleted=0 AND s.light BETWEEN ? AND ?
      AND abs(s.width*? - s.height*?) <= max(s.width, s.height, ?, ?)
      AND NOT EXISTS(SELECT 1 FROM creator_sync_items i WHERE i.asset_id=a.rowid_pk AND i.source_key LIKE ?)
    ORDER BY s.width*s.height DESC,a.rowid_pk`).iterate(creator,image.light-2,image.light+2,
      image.height,image.width,image.width,image.height,key.split(":")[0]+":%") as Iterable<{
        uid:string; id:number; version:string; size:number; width:number; height:number; lossless:number; pixels:Buffer; managed:number;
      }>;
  for (const row of rows) {
    if (!sameImage(image.pixels,row.pixels)) continue;
    const pixels = image.width*image.height - row.width*row.height;
    const better = pixels > 0 || (pixels === 0 && (Number(image.lossless) > row.lossless ||
      (Number(image.lossless) === row.lossless && !image.lossless && image.size > row.size)));
    return { uid:row.uid, version:row.version, id:row.id, upgrade:!!row.managed && better };
  }
}
