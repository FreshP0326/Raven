import type { KeyboardEvent } from "react";
import type { NavigationKey } from "./layouts";

export function navigationKey(event: KeyboardEvent<HTMLButtonElement>): NavigationKey | undefined {
  const { key } = event;
  if (key !== "ArrowUp" && key !== "ArrowDown" && key !== "ArrowLeft" && key !== "ArrowRight") return;
  if (event.target !== event.currentTarget || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
      document.querySelector('.ctx-menu, dialog[open], [aria-modal="true"]')) return;
  return key;
}
