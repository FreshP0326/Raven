import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { readStableJson } from "../src/server/stable-json.js";

describe("readStableJson", () => {
  it("distinguishes valid, missing and transient JSON", async () => {
    const root = join(tmpdir(), `stable-json-${Date.now()}-${Math.random()}`);
    await mkdir(root, { recursive: true });
    try {
      const valid = join(root, "valid.json");
      const damaged = join(root, "damaged.json");
      await writeFile(valid, JSON.stringify({ ok: true }));
      await writeFile(damaged, "{");
      expect(await readStableJson<{ ok: boolean }>(valid)).toEqual({ state: "ok", value: { ok: true } });
      expect((await readStableJson(join(root, "missing.json"))).state).toBe("missing");
      expect((await readStableJson(damaged, [0])).state).toBe("transient");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
