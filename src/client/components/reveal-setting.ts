import type { SettingsHit } from "../settings-search";

// Only these controls switch views. Other segmented controls can persist changes.
const tabSelectors = {
  sync: '[aria-label="同步设置"] button',
  index: '[aria-label="索引分类"] button',
  security: '[role="tab"]',
  about: '[role="tab"]',
};

function findLabel(root: HTMLElement, label: string) {
  const nodes = [...root.querySelectorAll<HTMLElement>("strong,h2,h3,summary,label,button,.ui-field-label,[aria-label]")];
  return nodes.find(node => node.getAttribute("aria-label") === label || node.textContent?.trim() === label)
    ?? nodes.find(node => node.matches("strong,summary,.ui-field-label,button") &&
      node.textContent?.trim().startsWith(label) && /^[ （(·]/.test(node.textContent.trim().slice(label.length)));
}

export function revealSetting(root: HTMLElement, hit: SettingsHit) {
  const { section, label, tab, fallback } = hit;
  if (label === section.label) {
    root.scrollTop = 0;
    return;
  }

  let marked: HTMLElement | undefined;
  let switched = false;
  const observer = new MutationObserver(locate);
  function locate() {
    const id = section.id;
    if (!switched && (id === "sync" || id === "index" || id === "security" || id === "about")) {
      const destination = id === "about" ? label : tab;
      const button = [...root.querySelectorAll<HTMLButtonElement>(tabSelectors[id])]
        .find(item => item.textContent?.trim() === destination);
      if (!button) return;
      switched = true;
      if (!button.matches('[aria-pressed="true"],[aria-selected="true"]')) {
        button.click();
        if (destination !== label) return;
      }
    }
    const target = findLabel(root, label) ?? (fallback ? findLabel(root, fallback) : undefined)
      ?? (fallback === "同步时段" || fallback === "默认周期" ? findLabel(root, "后台自动同步") : undefined);
    if (!target) return;
    observer.disconnect();
    for (let parent: HTMLElement | null = target; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
      if (parent === root) break;
    }
    marked = target.closest<HTMLElement>(".settings-row,.shortcut-row,.ui-toggle-wrap,.ui-field") ?? target;
    marked.scrollIntoView?.({ block: "center", inline: "nearest" });
    marked.classList.add("settings-search-highlight");
    window.clearTimeout(timeout);
    timeout = window.setTimeout(clear, 1800);
  }
  function clear() {
    observer.disconnect();
    marked?.classList.remove("settings-search-highlight");
    window.clearTimeout(timeout);
  }
  // Lazy panels may mount before their settings arrive.
  let timeout = window.setTimeout(clear, 10000);
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  locate();
  return clear;
}
