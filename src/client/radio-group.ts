import type { KeyboardEvent } from "react";

/**
 * Implements WAI-ARIA radiogroup arrow-key navigation with roving focus.
 * Moves selection and focus to the next/previous radio option on Arrow keys.
 */
export function handleRadioGroupKeyDown<T>(
  event: KeyboardEvent<HTMLButtonElement>,
  options: readonly { value: T }[],
  currentIndex: number,
  onSelect: (value: T) => void,
): void {
  let delta = 0;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") delta = 1;
  else if (event.key === "ArrowLeft" || event.key === "ArrowUp") delta = -1;
  else return;

  event.preventDefault();
  const nextIndex = (currentIndex + delta + options.length) % options.length;
  onSelect(options[nextIndex].value);
  const group = event.currentTarget.closest('[role="radiogroup"]');
  const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  radios?.[nextIndex]?.focus();
}
