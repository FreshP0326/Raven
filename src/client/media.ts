import type { CreatorAvatarRef } from "../server/avatar-sites";
import type { MediaAccess } from "./types";
import type { ThumbnailWidth } from "../server/thumbnail-size";

export type MediaKind = "thumbnail" | "preview" | "original";
export type MediaTier = "standard" | "compact";

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

export function resolveMediaTier(input: {
  viewportWidth?: number;
  saveData?: boolean;
  effectiveType?: string;
}): MediaTier {
  if (input.saveData) return "compact";
  if (input.effectiveType === "slow-2g" || input.effectiveType === "2g" || input.effectiveType === "3g") {
    return "compact";
  }
  if (typeof input.viewportWidth === "number" && input.viewportWidth > 0 && input.viewportWidth <= 768) {
    return "compact";
  }
  return "standard";
}

export function detectClientMediaTier(viewportWidth?: number): MediaTier {
  const width = viewportWidth ?? (typeof window !== "undefined" ? window.innerWidth : undefined);
  const connection = typeof navigator !== "undefined"
    ? (navigator as Navigator & { connection?: NetworkInformationLike }).connection
    : undefined;
  return resolveMediaTier({
    viewportWidth: width,
    saveData: connection?.saveData,
    effectiveType: connection?.effectiveType,
  });
}

export function usableMediaAccess(access: MediaAccess | null, now = Date.now(), minimumTtlMs = 5_000): MediaAccess | null {
  return access && access.expiresAt > now + minimumTtlMs ? access : null;
}

export function mediaUrl(
  id: string,
  modificationTime: number,
  kind: MediaKind,
  access: MediaAccess | null,
  now = Date.now(),
  tier: MediaTier = "standard",
  thumbnailWidth: ThumbnailWidth | null = null,
  supportsThumbnailVariants = true,
): string {
  const params = new URLSearchParams({ v: String(modificationTime) });
  if (supportsThumbnailVariants && kind === "thumbnail") params.set("thumb", tier === "compact" ? "3" : "2");
  if (supportsThumbnailVariants && kind === "thumbnail" && thumbnailWidth) params.set("width", String(thumbnailWidth));
  if (supportsThumbnailVariants && tier === "compact" && (kind === "thumbnail" || kind === "preview")) {
    params.set("tier", "compact");
  }
  const signedAccess = kind === "original" ? null : usableMediaAccess(access, now);
  if (signedAccess) params.set("access", signedAccess.token);
  const cacheableKind = signedAccess ? `${kind}.webp` : kind;
  return `/media/${id}/${cacheableKind}?${params}`;
}

export function creatorAvatarHashUrl(
  hash: string,
  access: MediaAccess | null,
  now = Date.now(),
): string {
  const signedAccess = usableMediaAccess(access, now);
  if (signedAccess) {
    return `/media/creator-avatar/${hash}.webp?${new URLSearchParams({ access: signedAccess.token })}`;
  }
  return `/media/creator-avatar/${hash}.webp`;
}

export function creatorAvatarUrl(
  avatar: CreatorAvatarRef,
  access: MediaAccess | null,
  now = Date.now(),
): string {
  if (avatar.kind === "social") {
    return creatorAvatarHashUrl(avatar.hash, access, now);
  }
  return mediaUrl(avatar.id, avatar.modificationTime, "thumbnail", access, now);
}

export function creatorAvatarKey(avatar: CreatorAvatarRef): string {
  return avatar.kind === "social" ? `social:${avatar.hash}` : `asset:${avatar.id}:${avatar.modificationTime}`;
}
