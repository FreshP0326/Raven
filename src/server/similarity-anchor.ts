import type Database from "better-sqlite3";
import type { SimilaritySourceItem } from "./types.js";

export const POPCOUNT16 = new Uint8Array(65536);
for (let i = 1; i < 65536; i += 1) {
  POPCOUNT16[i] = POPCOUNT16[i >> 1] + (i & 1);
}

export function similarityFromBits(leftHi: number, leftLo: number, rightHi: number, rightLo: number): number {
  const xh = (leftHi ^ rightHi) >>> 0;
  const xl = (leftLo ^ rightLo) >>> 0;
  const distance = POPCOUNT16[xh & 0xffff] + POPCOUNT16[xh >>> 16] + POPCOUNT16[xl & 0xffff] + POPCOUNT16[xl >>> 16];
  return ((64 - distance) / 64) * 100;
}

export interface AnchorScan {
  hits: { item: SimilaritySourceItem; hi: number; lo: number }[];
  pending: SimilaritySourceItem[];
  scanned: number;
}

/** Return only direct matches and undecoded images from a single SQLite snapshot. */
export function scanAnchor(db: Database.Database, storage: "vault" | "eagle", id: string,
  threshold: number, version: number, classify: (ext: string) => string): AnchorScan | null {
  const vault = storage === "vault";
  const from = vault
    ? "FROM assets a JOIN blobs b ON b.id=a.blob_id"
    : `FROM items a LEFT JOIN item_phash b ON b.item_id=a.id AND b.modification_time=a.modification_time
       AND b.thumbnail_path=coalesce(a.thumbnail_path,'')`;
  const live = vault ? "+a.is_deleted=0 AND +a.media_type='image'" : "a.is_deleted=0";
  const uid = vault ? "a.uid" : "a.id";
  const bits = vault ? "b.phash_hi,b.phash_lo" : "b.hash_hi,b.hash_lo";
  return db.transaction(() => {
    const anchor = db.prepare(`SELECT ${bits},a.ext ${from} WHERE ${uid}=? AND ${live} AND b.phash_version=?`)
      .raw().get(id, version) as [number | null, number | null, string] | undefined;
    if (!anchor || anchor[0] == null || anchor[1] == null || classify(anchor[2]) !== "image") return null;
    const anchorHi = anchor[0], anchorLo = anchor[1];
    const images = new Map<string, boolean>();
    let scanned = 0;
    // A connection-local predicate avoids creating a JS row for every nonmatch.
    // The reader executes one synchronous scan at a time. Count only valid hashes.
    db.function("raven_anchor_match", (ext: string, algo: number | null, hi: number | null, lo: number | null) => {
      if (!images.has(ext)) images.set(ext, classify(ext) === "image");
      if (!images.get(ext)) return 0;
      if (algo !== version || hi == null || lo == null) return 1;
      scanned++;
      return Number(similarityFromBits(anchorHi, anchorLo, hi, lo) >= threshold);
    });
    const query = db.prepare(`SELECT ${uid} id,a.name,a.ext,a.size,a.width,a.height,
      a.modification_time modificationTime,a.star rating,
      ${vault ? "NULL thumbnailPath,b.content_hash contentHash" : "a.thumbnail_path thumbnailPath"},
      b.phash_version algo,${vault ? "b.phash_hi hi,b.phash_lo lo" : "b.hash_hi hi,b.hash_lo lo"}
      ${from} WHERE ${live} AND raven_anchor_match(a.ext,b.phash_version,${bits})`);
    const result: AnchorScan = { hits: [], pending: [], scanned: 0 };
    type Row = SimilaritySourceItem & { algo: number | null; hi: number | null; lo: number | null };
    for (const { algo, hi, lo, ...fields } of query.iterate() as Iterable<Row>) {
      const item = { ...fields, isDeleted: false };
      if (algo === version && hi != null && lo != null) result.hits.push({ item, hi, lo });
      else result.pending.push(item);
    }
    result.scanned = scanned;
    return result;
  })();
}
