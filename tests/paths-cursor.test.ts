import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "../src/server/lib/cursor.js";
import { normalizePathForCompareSync, resolveInsideRoot, safeRelativePath, sameResolvedPath } from "../src/server/lib/paths.js";

describe("path safety", () => {
  it("rejects paths outside the library", () => {
    const libRoot = resolve(tmpdir(), "raven-lib");
    expect(safeRelativePath(libRoot, resolve(tmpdir(), "outside.ini"))).toBeNull();
    expect(safeRelativePath(libRoot, join("..", "secret.txt"))).toBeNull();
    if (process.platform === "win32") {
      expect(safeRelativePath("C:\\library", "C:\\Windows\\system.ini")).toBeNull();
      expect(safeRelativePath("C:\\library", "..\\secret.txt")).toBeNull();
    }
  });

  it("normalizes path comparisons according to platform semantics", async () => {
    const mixed = resolve(tmpdir(), "RavenCaseCheck");
    expect(normalizePathForCompareSync(mixed, "win32")).toBe(mixed.toLowerCase());
    expect(normalizePathForCompareSync(mixed, "linux")).toBe(mixed);
    const root = join(tmpdir(), `raven-same-path-${Date.now()}`);
    await mkdir(root, { recursive: true });
    try {
      await expect(sameResolvedPath(root, join(root, "."))).resolves.toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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
    const malformed = Buffer.from(JSON.stringify({ value: 123, id: 42 })).toString("base64url");
    expect(decodeCursor(malformed)).toBeNull();
  });
});
