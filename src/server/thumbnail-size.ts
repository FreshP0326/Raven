export const THUMBNAIL_WIDTHS = [240, 360, 480, 640] as const;
export type ThumbnailWidth = (typeof THUMBNAIL_WIDTHS)[number];

export function parseThumbnailWidth(value: unknown): ThumbnailWidth | null {
  const width = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return THUMBNAIL_WIDTHS.find((candidate) => candidate === width) ?? null;
}

export function thumbnailHeight(width: ThumbnailWidth): number {
  return width === 240 ? 420 : Math.ceil(width * 640 / 360);
}
