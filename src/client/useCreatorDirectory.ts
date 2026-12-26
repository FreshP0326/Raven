import { useCallback, useEffect, useMemo, useState } from "react";
import type { CreatorDirectory } from "../server/vault/index";
import type { AvatarQueueStatus } from "../server/creator-avatars";
import { api } from "./api";
import { rememberCreatorDirectory } from "./components/creator-summary";

export function useCreatorDirectory(profileId: string | null, revision?: string) {
  const [result, setResult] = useState<{ profileId: string; directory: CreatorDirectory }>();
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!profileId) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    setError("");
    void api<CreatorDirectory>("/api/admin/creators?profileId=" + encodeURIComponent(profileId), { signal: controller.signal })
      .then(directory => {
        if (!controller.signal.aborted) {
          rememberCreatorDirectory(profileId, directory);
          setResult({ profileId, directory });
        }
      })
      .catch(reason => { if (!controller.signal.aborted) setError(String(reason)); });
    return () => controller.abort();
  }, [profileId, revision, version]);

  const updateAvatars = useCallback((changes: AvatarQueueStatus["changes"], finished: boolean) => {
    if (changes.length) {
      const avatars = new Map(changes.map(({ id, avatar }) => [id, avatar]));
      setResult(current => {
        if (!current || current.profileId !== profileId) return current;
        const creators = current.directory.creators.map(person => avatars.has(person.id)
          ? { ...person, avatar: avatars.get(person.id) ?? null } : person);
        return { profileId, directory: { ...current.directory, creators } };
      });
    }
    if (finished) setVersion(value => value + 1);
  }, [profileId]);

  const refresh = useCallback(() => setVersion(value => value + 1), []);
  const directory = result?.profileId === profileId ? result.directory : undefined;

  return useMemo(() => ({
    directory,
    error,
    updateAvatars,
    refresh,
  }), [directory, error, refresh, updateAvatars]);
}
