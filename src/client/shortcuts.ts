const ratings = [0, 1, 2, 3, 4, 5] as const;

export type ShortcutCommandId =
  | "classify"
  | `rate-${typeof ratings[number]}`
  | "focus-folder-search"
  | "toggle-sidebar"
  | "toggle-topbar"
  | "open-settings"
  | "view-waterfall"
  | "view-adaptive"
  | "view-grid"
  | "view-list"
  | "toggle-theme"
  | "viewer-prev"
  | "viewer-next"
  | "viewer-zoom-in"
  | "viewer-zoom-out"
  | "viewer-zoom-reset";

export type ShortcutGroup = "navigation" | "view" | "viewer";

export type ShortcutWhen = "always" | "!inputFocus" | "galleryOnly" | "lightboxOpen";

export interface ShortcutCommandMeta {
  id: ShortcutCommandId;
  label: string;
  group: ShortcutGroup;
  defaultKeys: readonly string[];
  defaultWhen: ShortcutWhen;
}

export interface ShortcutBinding {
  id: string;
  command: ShortcutCommandId;
  keys: string[];
  when: ShortcutWhen;
  custom?: boolean;
}

export const SHORTCUT_GROUP_ORDER: readonly ShortcutGroup[] = ["navigation", "view", "viewer"];

export const SHORTCUT_GROUP_LABELS: Record<ShortcutGroup, string> = {
  navigation: "导航",
  view: "视图",
  viewer: "查看器",
};

export const SHORTCUT_WHEN_OPTIONS: readonly { value: ShortcutWhen; label: string }[] = [
  { value: "always", label: "全局" },
  { value: "!inputFocus", label: "非输入时" },
  { value: "galleryOnly", label: "仅图库页" },
  { value: "lightboxOpen", label: "查看器打开时" },
];

export const SHORTCUT_COMMANDS: readonly ShortcutCommandMeta[] = [
  {
    id: "classify",
    label: "快速分类",
    group: "navigation",
    defaultKeys: ["F"],
    defaultWhen: "!inputFocus",
  },
  ...ratings.map((rating): ShortcutCommandMeta => ({
    id: `rate-${rating}`,
    label: rating ? `评为 ${rating} 星` : "清除评分",
    group: "viewer",
    defaultKeys: rating ? [String(rating)] : ["Shift", "0"],
    defaultWhen: "!inputFocus",
  })),
  {
    id: "focus-folder-search",
    label: "文件夹搜索：聚焦搜索",
    group: "navigation",
    defaultKeys: ["Ctrl", "Shift", "F"],
    defaultWhen: "!inputFocus",
  },
  {
    id: "toggle-sidebar",
    label: "左侧栏：切换显示",
    group: "navigation",
    defaultKeys: ["Ctrl", "B"],
    defaultWhen: "!inputFocus",
  },
  {
    id: "toggle-topbar",
    label: "顶部栏：切换显示",
    group: "navigation",
    defaultKeys: ["Ctrl", "Shift", "B"],
    defaultWhen: "!inputFocus",
  },
  {
    id: "open-settings",
    label: "设置：打开设置窗口",
    group: "navigation",
    defaultKeys: ["Ctrl", ","],
    defaultWhen: "always",
  },
  {
    id: "view-waterfall",
    label: "视图模式：瀑布流",
    group: "view",
    defaultKeys: ["Alt", "1"],
    defaultWhen: "galleryOnly",
  },
  {
    id: "view-adaptive",
    label: "视图模式：自适应",
    group: "view",
    defaultKeys: ["Alt", "2"],
    defaultWhen: "galleryOnly",
  },
  {
    id: "view-grid",
    label: "视图模式：网格",
    group: "view",
    defaultKeys: ["Alt", "3"],
    defaultWhen: "galleryOnly",
  },
  {
    id: "view-list",
    label: "视图模式：列表",
    group: "view",
    defaultKeys: ["Alt", "4"],
    defaultWhen: "galleryOnly",
  },
  {
    id: "toggle-theme",
    label: "外观：切换浅色/深色主题",
    group: "view",
    defaultKeys: ["Alt", "T"],
    defaultWhen: "!inputFocus",
  },
  {
    id: "viewer-prev",
    label: "查看器：上一张",
    group: "viewer",
    defaultKeys: ["ArrowLeft"],
    defaultWhen: "lightboxOpen",
  },
  {
    id: "viewer-next",
    label: "查看器：下一张",
    group: "viewer",
    defaultKeys: ["ArrowRight"],
    defaultWhen: "lightboxOpen",
  },
  {
    id: "viewer-zoom-in",
    label: "查看器：放大图片",
    group: "viewer",
    defaultKeys: ["="],
    defaultWhen: "lightboxOpen",
  },
  {
    id: "viewer-zoom-out",
    label: "查看器：缩小图片",
    group: "viewer",
    defaultKeys: ["-"],
    defaultWhen: "lightboxOpen",
  },
  {
    id: "viewer-zoom-reset",
    label: "查看器：重置缩放",
    group: "viewer",
    defaultKeys: ["0"],
    defaultWhen: "lightboxOpen",
  },
] as const;

export const SHORTCUT_COMMAND_MAP: Record<ShortcutCommandId, ShortcutCommandMeta> =
  SHORTCUT_COMMANDS.reduce((acc, cmd) => {
    acc[cmd.id] = cmd;
    return acc;
  }, {} as Record<ShortcutCommandId, ShortcutCommandMeta>);

export const SHORTCUTS_STORAGE_KEY = "raven-shortcuts-v1";

export function isMacPlatform(): boolean {
  if (typeof window !== "undefined") {
    const desktopPlatform = window.ravenDesktop?.platform;
    if (desktopPlatform) return desktopPlatform === "darwin";
  }
  if (typeof navigator !== "undefined") {
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  }
  return false;
}

export function getDefaultShortcutKeys(command: ShortcutCommandId, mac = isMacPlatform()): string[] {
  const keys = SHORTCUT_COMMAND_MAP[command].defaultKeys;
  return mac ? keys.map((token) => (token === "Ctrl" ? "Meta" : token)) : [...keys];
}

export function createDefaultShortcutBindings(mac = isMacPlatform()): ShortcutBinding[] {
  return SHORTCUT_COMMANDS.map((cmd) => ({
    id: cmd.id,
    command: cmd.id,
    keys: getDefaultShortcutKeys(cmd.id, mac),
    when: cmd.defaultWhen,
  }));
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);
const MODIFIER_ORDER = ["Ctrl", "Alt", "Shift", "Meta"] as const;
const VALID_WHEN = new Set<ShortcutWhen>(["always", "!inputFocus", "galleryOnly", "lightboxOpen"]);

export function normalizeKeyToken(key: string): string {
  if (key === " ") return "Space";
  const lower = key.toLocaleLowerCase();
  if (lower === "control" || lower === "ctrl") return "Ctrl";
  if (lower === "alt" || lower === "option") return "Alt";
  if (lower === "shift") return "Shift";
  if (lower === "meta" || lower === "cmd" || lower === "command") return "Meta";
  if (lower === "space" || lower === "spacebar") return "Space";
  if (lower === "escape" || lower === "esc") return "Escape";
  if (lower === "backspace") return "Backspace";
  if (lower === "enter") return "Enter";
  if (lower === "arrowleft") return "ArrowLeft";
  if (lower === "arrowright") return "ArrowRight";
  if (lower === "arrowup") return "ArrowUp";
  if (lower === "arrowdown") return "ArrowDown";
  if (key.length === 1) return key.toUpperCase();
  return key;
}

export function canonicalizeKeyCombo(keys: readonly string[]): string[] {
  const normalized = keys.map((token) => normalizeKeyToken(token.trim())).filter(Boolean);
  const modifiers = MODIFIER_ORDER.filter((mod) => normalized.includes(mod));
  const mainKeys = normalized.filter((token) => !MODIFIER_ORDER.includes(token as (typeof MODIFIER_ORDER)[number]));
  return [...modifiers, ...mainKeys.slice(0, 1)];
}

function keyTokenFromCode(code: string | undefined): string | null {
  if (!code) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (code === "Space") return "Space";
  if (code === "Minus") return "-";
  if (code === "Equal") return "=";
  if (code === "Comma") return ",";
  if (code === "Period") return ".";
  if (code === "BracketLeft") return "[";
  if (code === "BracketRight") return "]";
  return null;
}

export function eventToKeyCombo(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey"> & { code?: string }): string[] | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  const tokens: string[] = [];
  if (event.ctrlKey) tokens.push("Ctrl");
  if (event.altKey) tokens.push("Alt");
  if (event.shiftKey) tokens.push("Shift");
  if (event.metaKey) tokens.push("Meta");
  const fromCode = (event.altKey || event.ctrlKey || event.metaKey) ? keyTokenFromCode(event.code) : null;
  tokens.push(fromCode ?? normalizeKeyToken(event.key));
  return canonicalizeKeyCombo(tokens);
}

export function formatKeyLabel(token: string, mac = isMacPlatform()): string {
  switch (token) {
    case "ArrowLeft": return "←";
    case "ArrowRight": return "→";
    case "ArrowUp": return "↑";
    case "ArrowDown": return "↓";
    case "Escape": return "Esc";
    case "Backspace": return "⌫";
    case "Meta": return mac ? "⌘" : token;
    case "Alt": return mac ? "⌥" : token;
    case "Shift": return mac ? "⇧" : token;
    case "Ctrl": return mac ? "⌃" : token;
    default: return token;
  }
}

const canonicalComboCache = new Map<string, string[]>();

function getCanonicalCombo(keys: readonly string[]): string[] {
  const key = keys.join("\0");
  const cached = canonicalComboCache.get(key);
  if (cached) return cached;
  const canonical = canonicalizeKeyCombo(keys);
  if (canonicalComboCache.size > 512) canonicalComboCache.clear();
  canonicalComboCache.set(key, canonical);
  return canonical;
}

export function matchesShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey"> & { code?: string },
  keys: readonly string[],
): boolean {
  const canonical = getCanonicalCombo(keys);
  if (canonical.length === 0) return false;
  const wantCtrl = canonical.includes("Ctrl");
  const wantAlt = canonical.includes("Alt");
  const wantShift = canonical.includes("Shift");
  const wantMeta = canonical.includes("Meta");
  const mainKey = canonical.find((token) => !MODIFIER_ORDER.includes(token as (typeof MODIFIER_ORDER)[number]));
  if (!mainKey) return false;

  const actual = normalizeKeyToken(event.key);
  const codeToken = keyTokenFromCode(event.code);

  // Allow Shift+= ("+") on main keyboard to trigger "=" zoom-in binding.
  if (mainKey === "=" && actual === "+" && event.ctrlKey === wantCtrl && event.altKey === wantAlt && event.metaKey === wantMeta) {
    return true;
  }

  if (event.ctrlKey !== wantCtrl || event.altKey !== wantAlt || event.shiftKey !== wantShift || event.metaKey !== wantMeta) {
    return false;
  }
  const normalizedMain = normalizeKeyToken(mainKey);
  if (actual === normalizedMain) return true;
  if (event.shiftKey && event.code === "Digit0" && normalizedMain === "0") return true;
  if ((event.altKey || event.ctrlKey || event.metaKey) && codeToken && codeToken === normalizedMain) return true;
  return false;
}

export function hasNonShiftModifier(keys: readonly string[]): boolean {
  return keys.some((token) => token === "Ctrl" || token === "Alt" || token === "Meta");
}

export function matchesWhen(
  when: ShortcutWhen,
  context: { inputFocused: boolean; lightboxOpen: boolean; keys?: readonly string[] },
): boolean {
  switch (when) {
    case "always":
      if (context.inputFocused && context.keys && !hasNonShiftModifier(context.keys) && !context.keys.includes("Escape")) {
        return false;
      }
      return true;
    case "!inputFocus":
      return !context.inputFocused;
    case "galleryOnly":
      return !context.inputFocused && !context.lightboxOpen;
    case "lightboxOpen":
      return context.lightboxOpen;
  }
}

export function isEditableElement(target: EventTarget | null): boolean {
  const element = target instanceof HTMLElement ? target : null;
  if (!element) return false;
  return (
    element.tagName === "INPUT" ||
    element.tagName === "TEXTAREA" ||
    element.tagName === "SELECT" ||
    element.isContentEditable
  );
}

export function normalizeShortcutBindings(raw: unknown, mac = isMacPlatform()): ShortcutBinding[] {
  const defaults = createDefaultShortcutBindings(mac);
  if (!Array.isArray(raw)) return defaults;

  const byId = new Map<string, ShortcutBinding>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const command = record.command;
    if (typeof command !== "string" || !Object.hasOwn(SHORTCUT_COMMAND_MAP, command)) continue;
    const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : command;
    const rawKeys = Array.isArray(record.keys)
      ? canonicalizeKeyCombo(record.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0))
      : getDefaultShortcutKeys(command as ShortcutCommandId, mac);
    const when: ShortcutWhen =
      typeof record.when === "string" && VALID_WHEN.has(record.when as ShortcutWhen)
        ? (record.when as ShortcutWhen)
        : SHORTCUT_COMMAND_MAP[command as ShortcutCommandId].defaultWhen;
    byId.set(id, {
      id,
      command: command as ShortcutCommandId,
      keys: id === "rate-0" && !record.custom && rawKeys.join("") === "0" ? ["Shift", "0"] : rawKeys,
      when,
      custom: Boolean(record.custom) || id !== command,
    });
  }

  const merged: ShortcutBinding[] = defaults.map((def) => {
    const candidate = byId.get(def.id);
    return candidate && candidate.command === def.command ? candidate : def;
  });
  for (const binding of byId.values()) {
    if (binding.custom && !defaults.some((def) => def.id === binding.id)) {
      merged.push(binding);
    }
  }
  return merged;
}

export function readShortcutBindings(): ShortcutBinding[] {
  try {
    const raw = localStorage.getItem(SHORTCUTS_STORAGE_KEY);
    return raw ? normalizeShortcutBindings(JSON.parse(raw)) : createDefaultShortcutBindings();
  } catch {
    return createDefaultShortcutBindings();
  }
}

export function writeShortcutBindings(bindings: readonly ShortcutBinding[]): void {
  try {
    localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(bindings));
  } catch {
    // Ignore storage errors when browser storage is restricted.
  }
}

export function findShortcutConflict(
  bindings: readonly ShortcutBinding[],
  candidateId: string,
  candidateKeys: readonly string[],
  candidateWhen: ShortcutWhen,
): ShortcutBinding | null {
  const canonicalCandidate = canonicalizeKeyCombo(candidateKeys);
  if (canonicalCandidate.length === 0) return null;
  const sig = canonicalCandidate.join("+").toLocaleLowerCase();
  for (const binding of bindings) {
    if (binding.id === candidateId || binding.keys.length === 0) continue;
    if (canonicalizeKeyCombo(binding.keys).join("+").toLocaleLowerCase() !== sig) continue;
    const disjoint =
      (candidateWhen === "galleryOnly" && binding.when === "lightboxOpen") ||
      (candidateWhen === "lightboxOpen" && binding.when === "galleryOnly");
    if (!disjoint) return binding;
  }
  return null;
}

export function isBindingModified(binding: ShortcutBinding, mac = isMacPlatform()): boolean {
  if (binding.custom) return true;
  const meta = SHORTCUT_COMMAND_MAP[binding.command];
  return (
    binding.when !== meta.defaultWhen ||
    canonicalizeKeyCombo(binding.keys).join("+") !== canonicalizeKeyCombo(getDefaultShortcutKeys(binding.command, mac)).join("+")
  );
}
