import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CreatorDirectory } from "../server/vault/index";
import type { AvatarQueueStatus } from "../server/creator-avatars";
import { api } from "./api";
import { rememberCreatorDirectory } from "./components/creator-summary";

const REVISION_THROTTLE_MS = 3000;
const HYDRATE_DELAY_MS = 50;
const COUNTS_POLL_MS = 2000;

type FetchKind = "sidebar" | "full";

export function useCreatorDirectory(profileId: string | null, enabled: boolean, revision?: string) {
  const [result, setResult] = useState<{ profileId: string; directory: CreatorDirectory }>();
  const [error, setError] = useState("");

  const profileIdRef = useRef(profileId);
  profileIdRef.current = profileId;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const resultRef = useRef(result);
  resultRef.current = result;
  const lastRevisionRef = useRef(revision);

  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const isPrefetchRef = useRef(false);
  const pendingKindRef = useRef<FetchKind | null>(null);
  const manualPendingRef = useRef(false);
  const lastFetchAtRef = useRef(0);
  const hydrateTimerRef = useRef<number | undefined>(undefined);
  const throttleTimerRef = useRef<number | undefined>(undefined);
  const pollTimerRef = useRef<number | undefined>(undefined);

  const clearTimers = useCallback(() => {
    if (hydrateTimerRef.current !== undefined) {
      window.clearTimeout(hydrateTimerRef.current);
      hydrateTimerRef.current = undefined;
    }
    if (throttleTimerRef.current !== undefined) {
      window.clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = undefined;
    }
    if (pollTimerRef.current !== undefined) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
  }, []);

  const fetchDirectory = useCallback((targetProfileId: string, kind: FetchKind, isPrefetch = false) => {
    if (!targetProfileId || profileIdRef.current !== targetProfileId) return;
    if (inFlightRef.current) {
      if (kind === "full" || pendingKindRef.current === null) pendingKindRef.current = kind;
      return;
    }

    inFlightRef.current = true;
    isPrefetchRef.current = isPrefetch;
    if (!isPrefetch || kind === "full") {
      lastFetchAtRef.current = Date.now();
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort("timeout"), 35_000);
    abortRef.current = controller;
    if (!isPrefetch && enabledRef.current) setError("");

    const url =
      "/api/admin/creators?profileId=" +
      encodeURIComponent(targetProfileId) +
      (kind === "sidebar" ? "&view=sidebar" : "");

    void api<CreatorDirectory>(url, { signal: controller.signal })
      .then((directory) => {
        if (controller.signal.aborted || profileIdRef.current !== targetProfileId) return;
        inFlightRef.current = false;
        isPrefetchRef.current = false;
        abortRef.current = null;
        rememberCreatorDirectory(targetProfileId, directory);
        setResult({ profileId: targetProfileId, directory });
        setError("");

        if (!enabledRef.current) return;

        const queued = pendingKindRef.current;
        const wasManual = manualPendingRef.current;
        pendingKindRef.current = null;
        manualPendingRef.current = false;

        if (queued !== null) {
          if (wasManual) {
            fetchDirectory(targetProfileId, queued);
          } else if (kind === "sidebar" && directory.partial) {
            if (hydrateTimerRef.current !== undefined) window.clearTimeout(hydrateTimerRef.current);
            hydrateTimerRef.current = window.setTimeout(() => {
              hydrateTimerRef.current = undefined;
              if (enabledRef.current && profileIdRef.current === targetProfileId) {
                fetchDirectory(targetProfileId, queued);
              }
            }, HYDRATE_DELAY_MS);
          } else {
            const remaining = REVISION_THROTTLE_MS - (Date.now() - lastFetchAtRef.current);
            if (remaining <= 0) {
              fetchDirectory(targetProfileId, queued);
            } else if (throttleTimerRef.current === undefined) {
              throttleTimerRef.current = window.setTimeout(() => {
                throttleTimerRef.current = undefined;
                if (enabledRef.current && profileIdRef.current === targetProfileId) {
                  fetchDirectory(targetProfileId, queued);
                }
              }, remaining);
            }
          }
          return;
        }

        if (kind === "sidebar" && directory.partial) {
          if (hydrateTimerRef.current !== undefined) window.clearTimeout(hydrateTimerRef.current);
          hydrateTimerRef.current = window.setTimeout(() => {
            hydrateTimerRef.current = undefined;
            if (enabledRef.current && profileIdRef.current === targetProfileId) {
              fetchDirectory(targetProfileId, "full");
            }
          }, HYDRATE_DELAY_MS);
          return;
        }

        if (directory.countsReady === false) {
          if (pollTimerRef.current !== undefined) window.clearTimeout(pollTimerRef.current);
          const pollKind: FetchKind = directory.partial ? "sidebar" : "full";
          pollTimerRef.current = window.setTimeout(() => {
            pollTimerRef.current = undefined;
            if (enabledRef.current && profileIdRef.current === targetProfileId) {
              fetchDirectory(targetProfileId, pollKind);
            }
          }, COUNTS_POLL_MS);
        }
      })
      .catch((reason) => {
        if (abortRef.current !== controller || profileIdRef.current !== targetProfileId) return;
        inFlightRef.current = false;
        isPrefetchRef.current = false;
        abortRef.current = null;
        const timedOut = controller.signal.reason === "timeout";
        if (controller.signal.aborted && !timedOut) return;
        if (!enabledRef.current) return;
        setError(timedOut ? "创作者加载超时" : String(reason));
        const queued = pendingKindRef.current;
        const wasManual = manualPendingRef.current;
        pendingKindRef.current = null;
        manualPendingRef.current = false;
        if (queued !== null) {
          if (wasManual) {
            fetchDirectory(targetProfileId, queued);
          } else {
            const remaining = REVISION_THROTTLE_MS - (Date.now() - lastFetchAtRef.current);
            if (remaining <= 0) {
              fetchDirectory(targetProfileId, queued);
            } else if (throttleTimerRef.current === undefined) {
              throttleTimerRef.current = window.setTimeout(() => {
                throttleTimerRef.current = undefined;
                if (enabledRef.current && profileIdRef.current === targetProfileId) {
                  fetchDirectory(targetProfileId, queued);
                }
              }, remaining);
            }
          }
        }
      })
      .finally(() => window.clearTimeout(timeout));
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = false;
    isPrefetchRef.current = false;
    pendingKindRef.current = null;
    manualPendingRef.current = false;
    lastFetchAtRef.current = 0;
    clearTimers();
    setResult(undefined);
    setError("");
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
      isPrefetchRef.current = false;
      pendingKindRef.current = null;
      manualPendingRef.current = false;
      clearTimers();
    };
  }, [profileId, clearTimers]);

  useEffect(() => {
    if (!profileId) return;
    if (!enabled) {
      clearTimers();
      pendingKindRef.current = null;
      manualPendingRef.current = false;
      if (!isPrefetchRef.current && abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
        inFlightRef.current = false;
      }
      return;
    }

    const current = resultRef.current;
    if (!current || current.profileId !== profileId) {
      if (!inFlightRef.current) fetchDirectory(profileId, "sidebar");
      return;
    }
    if (current.directory.partial) {
      if (hydrateTimerRef.current !== undefined) window.clearTimeout(hydrateTimerRef.current);
      hydrateTimerRef.current = window.setTimeout(() => {
        hydrateTimerRef.current = undefined;
        if (enabledRef.current && profileIdRef.current === profileId) {
          fetchDirectory(profileId, "full");
        }
      }, HYDRATE_DELAY_MS);
      return;
    }
    const remaining = REVISION_THROTTLE_MS - (Date.now() - lastFetchAtRef.current);
    if (remaining <= 0) {
      fetchDirectory(profileId, "full");
    } else if (throttleTimerRef.current === undefined) {
      throttleTimerRef.current = window.setTimeout(() => {
        throttleTimerRef.current = undefined;
        if (enabledRef.current && profileIdRef.current === profileId) {
          fetchDirectory(profileId, "full");
        }
      }, remaining);
    }
  }, [profileId, enabled, clearTimers, fetchDirectory]);

  useEffect(() => {
    if (revision === lastRevisionRef.current) return;
    lastRevisionRef.current = revision;
    if (!profileId || !enabled) return;

    if (inFlightRef.current) {
      pendingKindRef.current = "full";
      return;
    }
    const remaining = REVISION_THROTTLE_MS - (Date.now() - lastFetchAtRef.current);
    if (remaining <= 0) {
      fetchDirectory(profileId, "full");
    } else if (throttleTimerRef.current === undefined) {
      throttleTimerRef.current = window.setTimeout(() => {
        throttleTimerRef.current = undefined;
        if (enabledRef.current && profileIdRef.current === profileId) {
          fetchDirectory(profileId, "full");
        }
      }, remaining);
    }
  }, [profileId, enabled, revision, fetchDirectory]);

  const refresh = useCallback(() => {
    const target = profileIdRef.current;
    if (!target) return;
    if (throttleTimerRef.current !== undefined) {
      window.clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = undefined;
    }
    if (inFlightRef.current) {
      manualPendingRef.current = true;
      pendingKindRef.current = "full";
      return;
    }
    fetchDirectory(target, "full");
  }, [fetchDirectory]);

  const prefetch = useCallback(() => {
    const target = profileIdRef.current;
    if (!target || enabledRef.current) return;
    if (resultRef.current?.profileId === target) return;
    if (inFlightRef.current) return;
    fetchDirectory(target, "sidebar", true);
  }, [fetchDirectory]);

  const updateAvatars = useCallback(
    (changes: AvatarQueueStatus["changes"], finished: boolean) => {
      if (changes.length) {
        const avatars = new Map(changes.map(({ id, avatar }) => [id, avatar]));
        setResult((current) => {
          if (!current || current.profileId !== profileId) return current;
          const creators = current.directory.creators.map((person) =>
            avatars.has(person.id) ? { ...person, avatar: avatars.get(person.id) ?? null } : person,
          );
          return { profileId, directory: { ...current.directory, creators } };
        });
      }
      if (finished) refresh();
    },
    [profileId, refresh],
  );

  const directory = result?.profileId === profileId ? result.directory : undefined;

  return useMemo(
    () => ({
      directory,
      error,
      updateAvatars,
      refresh,
      prefetch,
    }),
    [directory, error, prefetch, refresh, updateAvatars],
  );
}
