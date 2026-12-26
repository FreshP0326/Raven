import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readMtimeIndex } from "../src/server/mtime-index.js";

it("returns ordered changes and retains the full marker when nothing changed", async () => {
  const root = await mkdtemp(join(tmpdir(), "raven-mtime-"));
  try {
    const path = join(root, "mtime.json");
    await writeFile(path, JSON.stringify({ all: 3, newer: 300, older: 100, middle: 200 }));
    expect(await readMtimeIndex(path, 100)).toEqual({ all: 3, maximum: 300, entries: [["middle", 200], ["newer", 300]] });
    expect(await readMtimeIndex(path, 300)).toEqual({ all: 3, maximum: 300, entries: [] });
    expect(await readMtimeIndex(join(root, "missing.json"), 0)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
