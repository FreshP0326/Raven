import { describe, expect, it } from "vitest";
import { createMediaAccess, readMediaAccess } from "../src/server/lib/media-access.js";

describe("media access tokens", () => {
  it("signs a stable scoped token and rejects tampering or expiration", () => {
    const now = 1_800_000_000_000;
    const first = createMediaAccess("folder:ILLUSTRATION", "test-secret", 900, now);
    const second = createMediaAccess("folder:ILLUSTRATION", "test-secret", 900, now + 1_000);
    expect(second.token).toBe(first.token);
    expect(readMediaAccess(first.token, "test-secret", now)).toEqual({
      scope: "folder:ILLUSTRATION",
      expiresAt: first.expiresAt,
    });
    expect(readMediaAccess(`${first.token.slice(0, -1)}x`, "test-secret", now)).toBeNull();
    expect(readMediaAccess(first.token, "wrong-secret", now)).toBeNull();
    expect(readMediaAccess(first.token, "test-secret", first.expiresAt)).toBeNull();
  });
});
