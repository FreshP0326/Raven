import { describe, expect, it } from "vitest";
import { mediaUrl } from "../src/client/media";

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
