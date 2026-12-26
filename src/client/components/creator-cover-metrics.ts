export const CREATOR_COVER_MIN_HEIGHT = 96;
export const CREATOR_COVER_MAX_HEIGHT = 175;
export const CREATOR_COVER_HEIGHT_RATIO = 0.14;
export const DEFAULT_CREATOR_COVER_WIDTH = 1200;
export const CREATOR_COVER_PORTRAIT_OVERLAP = 18;

export type CoverMetrics = {
  width: number;
  height: number;
  aspectRatio: number;
  portraitSize: number;
  portraitInset: number;
  portraitOverlap: number;
};

export function computeCoverMetrics(
  measuredWidth: number,
  measuredHeight: number,
  hasCoverImage: boolean,
): CoverMetrics {
  const validWidth = Number.isFinite(measuredWidth) && measuredWidth > 0;
  const width = validWidth ? measuredWidth : DEFAULT_CREATOR_COVER_WIDTH;
  const expectedHeight = Math.min(
    CREATOR_COVER_MAX_HEIGHT,
    Math.max(CREATOR_COVER_MIN_HEIGHT, width * CREATOR_COVER_HEIGHT_RATIO),
  );
  const validHeight =
    hasCoverImage && validWidth && Number.isFinite(measuredHeight) && measuredHeight > 0;
  const height = validHeight ? measuredHeight : expectedHeight;
  const portraitSize = width <= 540 ? 64 : 78;
  const portraitInset = Math.min(32, Math.max(14, width * 0.03));

  return {
    width,
    height,
    aspectRatio: width / height,
    portraitSize,
    portraitInset,
    portraitOverlap: CREATOR_COVER_PORTRAIT_OVERLAP,
  };
}

export function coverAvatarOverlayLayout(metrics: CoverMetrics) {
  const hangPct = ((metrics.portraitSize - metrics.portraitOverlap) / metrics.width) * 100;
  return {
    left: `${((metrics.portraitInset / metrics.width) * 100).toFixed(3)}%`,
    top: `calc(100% - ${((metrics.portraitOverlap / metrics.height) * 100).toFixed(3)}%)`,
    width: `${((metrics.portraitSize / metrics.width) * 100).toFixed(3)}%`,
    marginBottom: `${hangPct.toFixed(3)}%`,
  };
}
