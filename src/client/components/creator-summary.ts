import type { CreatorAvatarRef, CreatorDetail, CreatorDirectory } from "../../server/vault/index";

// Keep only metadata already fetched by the profile or directory, never fetch details per list row.
const summaries = new Map<string, { avatar: CreatorAvatarRef | null; lastSync?: string | null }>();

export function rememberCreator(profileId: string, id: string, { avatar, lastSync }: Pick<CreatorDetail, "avatar" | "lastSync">) {
  const key = JSON.stringify([profileId, id]);
  summaries.delete(key);
  summaries.set(key, { avatar, lastSync });
  if (summaries.size > 500) summaries.delete(summaries.keys().next().value!);
}

export function rememberCreatorDirectory(profileId: string, directory: CreatorDirectory) {
  for (const creator of directory.creators) {
    const key = JSON.stringify([profileId, creator.id]);
    const prev = summaries.get(key);
    summaries.delete(key);
    summaries.set(key, {
      avatar: creator.avatar ?? (prev?.avatar?.kind === "asset" ? prev.avatar : null),
      lastSync: prev?.lastSync,
    });
    if (summaries.size > 500) summaries.delete(summaries.keys().next().value!);
  }
}

export function creatorSummary(profileId: string, id: string) {
  return summaries.get(JSON.stringify([profileId, id]));
}
