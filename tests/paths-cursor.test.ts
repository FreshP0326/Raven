import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "../src/server/lib/cursor.js";
import { resolveInsideRoot, safeRelativePath } from "../src/server/lib/paths.js";

describe("path safety", () => {
  it("rejects paths outside the library", () => {
    expect(safeRelativePath("C:\\library", "C:\\Windows\\system.ini")).toBeNull();
    expect(safeRelativePath("C:\\library", "..\\secret.txt")).toBeNull();
  });

  it("verifies the real file is inside the root", async () => {
    const root = join(tmpdir(), `raven-path-${Date.now()}`);
    await mkdir(join(root, "images"), { recursive: true });
    await writeFile(join(root, "images", "safe.jpg"), "ok");
    await expect(resolveInsideRoot(root, "images/safe.jpg")).resolves.toContain("safe.jpg");
    await expect(resolveInsideRoot(root, "../outside.jpg")).rejects.toThrow();
    await rm(root, { recursive: true, force: true });
  });
});

describe("cursor", () => {
  it("round trips and rejects invalid values", () => {
    const cursor = encodeCursor({ value: 123, id: "ABC123" });
    expect(decodeCursor(cursor)).toEqual({ value: 123, id: "ABC123" });
    expect(decodeCursor("not-a-cursor")).toBeNull();
  });
});
