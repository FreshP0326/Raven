import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Decision, RecordChanges, UndoEntry } from "./organize";
import type { LibraryResponse } from "./types";

export function useScreening(
  library: LibraryResponse | null,
  libraryRef: RefObject<LibraryResponse | null>,
  selectedId: string | undefined,
  queryKey: string,
  creatorMode: boolean,
) {
  const history = useRef<UndoEntry[]>([]);
  const [undoCount, setUndoCount] = useState(0);
  const [lastTargets, setLastTargets] = useState<string[]>([]);
  const [decisions, setDecisions] = useState(() => new Map<string, Decision>());
  const [screening, setScreening] = useState(false);
  const reviewScope = library?.profileId;
  useEffect(() => {
    history.current = [];
    setUndoCount(0);
    setLastTargets((prev) => (prev.length === 0 ? prev : []));
    setDecisions((prev) => (prev.size === 0 ? prev : new Map()));
    setScreening(false);
  }, [reviewScope, library?.role]);
  useEffect(() => {
    if (!selectedId) setScreening(false);
  }, [selectedId]);

  const clearDecisions = useCallback(() => {
    setDecisions((prev) => (prev.size === 0 ? prev : new Map()));
    history.current = history.current.filter((entry) => entry.changes[0]?.kind !== "decision");
    setUndoCount(history.current.length);
  }, []);
  useEffect(clearDecisions, [clearDecisions, queryKey, creatorMode]);

  const record = useCallback<RecordChanges>(
    (changes) => {
      if (!changes.length || libraryRef.current?.profileId !== reviewScope) return;
      history.current = [...history.current.slice(-49), { changes, focus: selectedId }];
      setUndoCount(history.current.length);
    },
    [libraryRef, reviewScope, selectedId],
  );

  function mark(id: string, value?: Decision) {
    setDecisions((previous) => {
      const next = new Map(previous);
      if (value) next.set(id, value);
      else next.delete(id);
      return next;
    });
  }

  const rejectedCount = useMemo(() => {
    let count = 0;
    for (const decision of decisions.values()) if (decision === "reject") count++;
    return count;
  }, [decisions]);

  return {
    history, undoCount, setUndoCount, lastTargets, setLastTargets,
    decisions, screening, setScreening, record, mark, clearDecisions, rejectedCount,
  };
}
