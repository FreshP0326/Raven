import type { CreatorAvatarRef, CreatorDetail, CreatorDirectory } from "../../server/vault/index";

export const CREATOR_SUMMARY_CACHE_LIMIT = 4096;

// Keep only metadata already fetched by the profile or directory, never fetch details per list row.
const summaries = new Map<string, { avatar: CreatorAvatarRef | null; lastSync?: string | null }>();

function summaryKey(profileId: string | null | undefined, id: string): string {
  return `${profileId ?? ""}\0${id}`;
}

export function rememberCreator(profileId: string | null | undefined, id: string, { avatar, lastSync }: Pick<CreatorDetail, "avatar" | "lastSync">) {
  const key = summaryKey(profileId, id);
  summaries.delete(key);
  summaries.set(key, { avatar, lastSync });
  while (summaries.size > CREATOR_SUMMARY_CACHE_LIMIT) summaries.delete(summaries.keys().next().value!);
}

export function rememberCreatorDirectory(profileId: string | null | undefined, directory: CreatorDirectory) {
  for (const creator of directory.creators) {
    const key = summaryKey(profileId, creator.id);
    const prev = summaries.get(key);
    summaries.delete(key);
    summaries.set(key, {
      avatar: creator.avatar ?? (prev?.avatar?.kind === "asset" ? prev.avatar : null),
      lastSync: prev?.lastSync,
    });
    while (summaries.size > CREATOR_SUMMARY_CACHE_LIMIT) summaries.delete(summaries.keys().next().value!);
  }
}

export function creatorSummary(profileId: string | null | undefined, id: string) {
  const key = summaryKey(profileId, id);
  const value = summaries.get(key);
  if (value !== undefined) {
    summaries.delete(key);
    summaries.set(key, value);
  }
  return value;
}

export function clearCreatorSummaryCache(): void {
  summaries.clear();
}
