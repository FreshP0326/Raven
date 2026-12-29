import { describe, expect, it } from "vitest";
import { creatorAvatarUrl, mediaUrl } from "../src/client/media";

describe("client media URLs", () => {
  const now = 1_800_000_000_000;

  it("uses a valid signed cache URL", () => {
    const access = { token: "signed-token", expiresAt: now + 60_000 };
    expect(mediaUrl("ITEM100", 123, "thumbnail", access, now)).toBe("/media/ITEM100/thumbnail.webp?v=123&thumb=2&access=signed-token");
  });

  it("drops expired or nearly expired signatures and falls back to the authenticated route", () => {
    for (const ttl of [-1, 4_000, 5_000]) {
      const access = { token: "expired-token", expiresAt: now + ttl };
      expect(mediaUrl("ITEM100", 123, "thumbnail", access, now), String(ttl)).toBe("/media/ITEM100/thumbnail?v=123&thumb=2");
    }
  });

  it("never puts a media signature on original-file URLs", () => {
    const access = { token: "signed-token", expiresAt: now + 60_000 };
    expect(mediaUrl("ITEM100", 123, "original", access, now)).toBe("/media/ITEM100/original?v=123");
    expect(mediaUrl("ITEM100", 123, "original", access, now, "compact")).toBe("/media/ITEM100/original?v=123");
  });

  it("builds creator avatar URLs for both social hashes and fallback assets", () => {
    const access = { token: "signed-token", expiresAt: now + 60_000 };
    const hash = "a".repeat(64);
    const social = { kind: "social", hash, site: "pixiv", account: "11", fetchedAt: 1 } as const;
    expect(creatorAvatarUrl(social, null, now)).toBe('/media/creator-avatar/' + hash + '.webp');
    expect(creatorAvatarUrl(social, access, now))
      .toBe(`/media/creator-avatar/${hash}.webp?access=signed-token`);
    expect(creatorAvatarUrl({ kind: "asset", id: "ITEM1", name: "Art", ext: "png", modificationTime: 456 }, access, now))
      .toBe("/media/ITEM1/thumbnail.webp?v=456&thumb=2&access=signed-token");
  });
});

describe("Vault thumbnail cache URLs", () => {
  it("keeps the same thumbnail URL across network tiers", () => {
    const standard = mediaUrl("asset-1", 42, "thumbnail", null, undefined, "standard", 960, false);
    const compact = mediaUrl("asset-1", 42, "thumbnail", null, undefined, "compact", 960, false);

    expect(standard).toBe("/media/asset-1/thumbnail?v=42");
    expect(compact).toBe(standard);
  });

  it("keeps variant parameters for the legacy media service", () => {
    expect(mediaUrl("asset-1", 42, "thumbnail", null, undefined, "compact", 960)).toBe(
      "/media/asset-1/thumbnail?v=42&thumb=3&width=960&tier=compact",
    );
  });
});
