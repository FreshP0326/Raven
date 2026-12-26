import { useEffect, useEffectEvent } from "react";
import { isEditableElement, matchesShortcut, matchesWhen, type ShortcutBinding, type ShortcutCommandId } from "./shortcuts";

export function useGlobalShortcuts(
  enabled: boolean,
  bindings: ShortcutBinding[],
  lightboxOpen: boolean,
  actions: Partial<Record<ShortcutCommandId, () => void>>,
) {
  const handle = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || event.isComposing) return;
    const inputFocused = isEditableElement(event.target);
    for (const { command, when, keys } of bindings) {
      const action = actions[command];
      if (!action || !matchesWhen(when, { inputFocused, lightboxOpen, keys }) || !matchesShortcut(event, keys)) continue;
      event.preventDefault();
      action();
      return;
    }
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => handle(event);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // Effect events are excluded from dependencies in React 19.2.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
}
