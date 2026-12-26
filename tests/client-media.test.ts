import { describe, expect, it } from "vitest";
import { creatorAvatarHashUrl, creatorAvatarUrl, mediaUrl, usableMediaAccess } from "../src/client/media";

describe("client media URLs", () => {
  const now = 1_800_000_000_000;

  it("uses a valid signed cache URL", () => {
    const access = { token: "signed-token", expiresAt: now + 60_000 };
    expect(usableMediaAccess(access, now)).toBe(access);
    expect(mediaUrl("ITEM100", 123, "thumbnail", access, now)).toBe("/media/ITEM100/thumbnail.webp?v=123&thumb=2&access=signed-token");
  });

  it("drops expired or nearly expired signatures and falls back to the authenticated route", () => {
    const expired = { token: "expired-token", expiresAt: now - 1 };
    const expiring = { token: "expiring-token", expiresAt: now + 4_000 };
    expect(usableMediaAccess(expired, now)).toBeNull();
    expect(usableMediaAccess(expiring, now)).toBeNull();
    expect(mediaUrl("ITEM100", 123, "thumbnail", expired, now)).toBe("/media/ITEM100/thumbnail?v=123&thumb=2");
    expect(mediaUrl("ITEM100", 123, "thumbnail", expiring, now)).toBe("/media/ITEM100/thumbnail?v=123&thumb=2");
  });

  it("never puts a media signature on original-file URLs", () => {
    const access = { token: "signed-token", expiresAt: now + 60_000 };
    expect(mediaUrl("ITEM100", 123, "original", access, now)).toBe("/media/ITEM100/original?v=123");
    expect(mediaUrl("ITEM100", 123, "original", access, now, "compact")).toBe("/media/ITEM100/original?v=123");
  });

  it("builds creator avatar URLs for both social hashes and fallback assets", () => {
    const access = { token: "signed-token", expiresAt: now + 60_000 };
    const hash = "a".repeat(64);
    expect(creatorAvatarHashUrl(hash, access, now)).toBe(`/media/creator-avatar/${hash}.webp?access=signed-token`);
    expect(creatorAvatarHashUrl(hash, null, now)).toBe(`/media/creator-avatar/${hash}.webp`);
    expect(creatorAvatarUrl({ kind: "social", hash, site: "pixiv", account: "11", fetchedAt: 1 }, access, now))
      .toBe(`/media/creator-avatar/${hash}.webp?access=signed-token`);
    expect(creatorAvatarUrl({ kind: "asset", id: "ITEM1", name: "Art", ext: "png", modificationTime: 456 }, access, now))
      .toBe("/media/ITEM1/thumbnail.webp?v=456&thumb=2&access=signed-token");
  });
});
