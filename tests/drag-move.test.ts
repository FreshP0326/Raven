import { describe, expect, it } from "vitest";
import type { Folder } from "../src/client/types";
import { itemMoveSourceFolderId, planMove } from "../src/client/drag-move";

const folders: Folder[] = [
  { id: "A", name: "A", children: [
    { id: "A1", name: "A1", children: [] },
    { id: "A2", name: "A2", children: [{ id: "A2X", name: "A2X" }] },
  ] },
  { id: "B", name: "B" },
];

describe("item move source selection", () => {
  it("uses add-only semantics only for a parent folder with included descendants", () => {
    expect(itemMoveSourceFolderId("A", true, folders)).toBeNull();
    expect(itemMoveSourceFolderId("B", true, folders)).toBe("B");
    expect(itemMoveSourceFolderId("B", false, folders)).toBe("B");
    expect(itemMoveSourceFolderId(null, true, folders)).toBeNull();
  });
});

describe("move planning", () => {

  it("allows an item move to root that clears only the source membership", () => {
    expect(planMove({ kind: "item", itemIds: ["I1"], sourceFolderId: "A" }, null, folders)).toEqual({
      kind: "ok",
      operation: { kind: "item", itemIds: ["I1"], sourceFolderId: "A", targetFolderId: null },
    });
  });

  it("rejects a folder move into itself or a descendant", () => {
    expect(planMove({ kind: "folder", folderId: "A" }, "A", folders).kind).toBe("noop");
    expect(planMove({ kind: "folder", folderId: "A" }, "A2X", folders)).toEqual({ kind: "invalid", reason: expect.any(String) });
  });
});
