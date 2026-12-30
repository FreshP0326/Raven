import { open } from "node:fs/promises";
import { extname } from "node:path";
import { loadSharp } from "./lib/lazy-sharp.js";
import { formatFor, normalizeExtension, type FormatPlugin } from "./media-types.js";

type Dimensions = { width: number; height: number };

// Windows uncompressed bitmaps store rows on four-byte boundaries, sometimes top-down.
export function bitmapDimensions(header: Buffer, size: number): Dimensions | null {
  if (header.length < 54 || header.toString("latin1", 0, 2) !== "BM") return null;
  const offset = header.readUInt32LE(10);
  const dib = header.readUInt32LE(14);
  const width = header.readInt32LE(18);
  const height = Math.abs(header.readInt32LE(22));
  const depth = header.readUInt16LE(28);
  if (dib < 40 || offset < 14 + dib || header.readUInt16LE(26) !== 1 ||
      ![24, 32].includes(depth) || header.readUInt32LE(30) !== 0 ||
      width <= 0 || !height || width * height > 100_000_000) return null;
  const stride = Math.ceil(width * depth / 32) * 4;
  return offset + stride * height <= size ? { width, height } : null;
}

const readers = {
  async sharp(path: string) {
    const sharp = await loadSharp();
    const { width, height } = await sharp(path).metadata();
    return width && height ? { width, height } : null;
  },
  async photoshop(path: string) {
    const file = await open(path, "r");
    try {
      const header = Buffer.alloc(26);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (bytesRead !== 26 || header.toString("ascii", 0, 4) !== "8BPS") return null;
      const version = header.readUInt16BE(4);
      const limit = version === 1 ? 30_000 : version === 2 ? 300_000 : 0;
      const width = header.readUInt32BE(18);
      const height = header.readUInt32BE(14);
      return width && height && width <= limit && height <= limit ? { width, height } : null;
    } finally {
      await file.close();
    }
  },
} satisfies Record<NonNullable<FormatPlugin["metadata"]>, (path: string) => Promise<Dimensions | null>>;

// Metadata is best-effort: a damaged preview must not prevent importing the original.
export async function readFormatMetadata(path: string, extension = extname(path)): Promise<Dimensions | null> {
  if (normalizeExtension(extension) === "bmp") {
    const file = await open(path, "r").catch(() => null);
    if (!file) return null;
    try {
      const header = Buffer.alloc(54);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      return bitmapDimensions(header.subarray(0, bytesRead), (await file.stat()).size);
    } finally {
      await file.close();
    }
  }
  const reader = formatFor(extension)?.metadata;
  return reader ? readers[reader](path).catch(() => null) : null;
}
