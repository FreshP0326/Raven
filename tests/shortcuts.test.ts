import { describe, expect, it } from "vitest";
import {
  createDefaultShortcutBindings,
  formatKeyLabel,
  getDefaultShortcutKeys,
  isBindingModified,
  normalizeShortcutBindings,
} from "../src/client/shortcuts";

describe("shortcuts registry and matching", () => {

  it("rejects prototype keys and id/command mismatches during normalization", () => {
    const normalized = normalizeShortcutBindings([
      { id: "constructor", command: "constructor", keys: ["X"], when: "always" },
      { id: "view-grid", command: "toggle-theme", keys: ["Ctrl", "G"], when: "always" },
      { id: "toggle-sidebar", command: "toggle-sidebar", keys: ["alt", "ctrl", "b"], when: "always" },
      { id: "custom:view-grid:1", command: "view-grid", keys: ["G"], when: "galleryOnly", custom: true },
      { id: "bad", command: "non-existent", keys: ["X"], when: "always" },
    ], false);
    const sidebar = normalized.find((b) => b.id === "toggle-sidebar");
    expect(sidebar?.keys).toEqual(["Ctrl", "Alt", "B"]);
    expect(sidebar && isBindingModified(sidebar, false)).toBe(true);
    // Mismatched id/command must not hijack view-grid default
    expect(normalized.find((b) => b.id === "view-grid")?.command).toBe("view-grid");
    expect(normalized.some((b) => b.id === "custom:view-grid:1")).toBe(true);
    expect(formatKeyLabel("ArrowLeft", false)).toBe("←");
  });

  it("uses Command defaults and symbols on macOS", () => {
    const macDefaults = createDefaultShortcutBindings(true);
    const sidebar = macDefaults.find((b) => b.id === "toggle-sidebar");
    const settings = macDefaults.find((b) => b.id === "open-settings");
    expect(sidebar?.keys).toEqual(["Meta", "B"]);
    expect(settings?.keys).toEqual(["Meta", ","]);
    expect(getDefaultShortcutKeys("toggle-topbar", true)).toEqual(["Meta", "Shift", "B"]);
    expect(sidebar && isBindingModified(sidebar, true)).toBe(false);
    expect(sidebar && isBindingModified(sidebar, false)).toBe(true);
    expect(formatKeyLabel("Meta", true)).toBe("⌘");
    expect(formatKeyLabel("Alt", true)).toBe("⌥");
    expect(formatKeyLabel("Shift", true)).toBe("⇧");
    expect(formatKeyLabel("Ctrl", true)).toBe("⌃");
    expect(formatKeyLabel("Meta", false)).toBe("Meta");
  });
});
