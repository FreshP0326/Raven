import type { CreatorAvatarRef } from "../../server/vault/index";
import type { MediaAccess } from "../types";
import { creatorSummary } from "./creator-summary";
import { creatorAvatarKey, creatorAvatarUrl } from "../media";

export function CreatorAvatar({ id, name, profileId, mediaAccess, avatar, tone }: {
  id: string;
  name: string;
  profileId: string;
  mediaAccess: MediaAccess | null;
  tone?: number;
  avatar?: CreatorAvatarRef | null;
}) {
  const resolved = avatar ?? creatorSummary(profileId, id)?.avatar ?? null;
  return <span className="sc-avatar" data-tone={tone} aria-hidden="true">
    {Array.from(name).find(c => /[\p{L}\p{N}]/u.test(c)) ?? Array.from(name)[0]}
    {resolved && (
      <img
        key={creatorAvatarKey(resolved)}
        loading="lazy"
        alt=""
        src={creatorAvatarUrl(resolved, mediaAccess)}
        onError={e => { e.currentTarget.hidden = true; }}
      />
    )}
  </span>;
}
