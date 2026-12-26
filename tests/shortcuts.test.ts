import { describe, expect, it } from "vitest";
import { formatKeyLabel, isBindingModified, normalizeShortcutBindings } from "../src/client/shortcuts";

describe("shortcuts registry and matching", () => {

  it("rejects prototype keys and id/command mismatches during normalization", () => {
    const normalized = normalizeShortcutBindings([
      { id: "constructor", command: "constructor", keys: ["X"], when: "always" },
      { id: "view-grid", command: "toggle-theme", keys: ["Ctrl", "G"], when: "always" },
      { id: "toggle-sidebar", command: "toggle-sidebar", keys: ["alt", "ctrl", "b"], when: "always" },
      { id: "custom:view-grid:1", command: "view-grid", keys: ["G"], when: "galleryOnly", custom: true },
      { id: "bad", command: "non-existent", keys: ["X"], when: "always" },
    ]);
    const sidebar = normalized.find((b) => b.id === "toggle-sidebar");
    expect(sidebar?.keys).toEqual(["Ctrl", "Alt", "B"]);
    expect(sidebar && isBindingModified(sidebar)).toBe(true);
    // Mismatched id/command must not hijack view-grid default
    expect(normalized.find((b) => b.id === "view-grid")?.command).toBe("view-grid");
    expect(normalized.some((b) => b.id === "custom:view-grid:1")).toBe(true);
    expect(formatKeyLabel("ArrowLeft")).toBe("←");
  });
});
