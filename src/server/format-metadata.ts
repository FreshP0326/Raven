import { open } from "node:fs/promises";
import { extname } from "node:path";
import { loadSharp } from "./lib/lazy-sharp.js";
import { formatFor, type FormatPlugin } from "./media-types.js";

type Dimensions = { width: number; height: number };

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
  const reader = formatFor(extension)?.metadata;
  return reader ? readers[reader](path).catch(() => null) : null;
}
