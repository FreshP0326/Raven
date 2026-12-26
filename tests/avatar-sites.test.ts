import { describe, expect, it } from "vitest";
import {
  DEFAULT_AVATAR_ORDER,
  isAvatarPolicy,
  normalizeAvatarPolicy,
  parseSocialAvatarUrl,
} from "../src/server/avatar-sites.js";

describe("avatar-sites contract", () => {
  it("parses all 7 supported social sites and rejects reserved/invalid URLs", () => {
    expect(parseSocialAvatarUrl("123456", "pixiv")).toEqual({
      site: "pixiv",
      account: "123456",
      label: "ID 123456",
      profileUrl: "https://www.pixiv.net/users/123456",
    });
    expect(parseSocialAvatarUrl("123456")).toBeNull();
    expect(parseSocialAvatarUrl("https://www.pixiv.net/en/users/987/artworks")?.account).toBe("987");
    expect(parseSocialAvatarUrl("https://www.pixiv.net/member_illust.php?id=555")).toMatchObject({
      site: "pixiv",
      account: "555",
      profileUrl: "https://www.pixiv.net/users/555",
    });
    expect(parseSocialAvatarUrl("https://www.pixiv.net/member.php?id=42")?.account).toBe("42");

    expect(parseSocialAvatarUrl("https://twitter.com/MikaPikaZo")).toEqual({
      site: "x",
      account: "mikapikazo",
      label: "@MikaPikaZo",
      profileUrl: "https://x.com/MikaPikaZo",
    });
    expect(parseSocialAvatarUrl("https://mobile.x.com/sample_artist/status/123")?.account).toBe("sample_artist");
    expect(parseSocialAvatarUrl("https://x.com/i/user/783214")).toBeNull();
    expect(parseSocialAvatarUrl("https://x.com/intent/tweet")).toBeNull();
    expect(parseSocialAvatarUrl("https://x.com/home")).toBeNull();

    expect(parseSocialAvatarUrl("https://mika.fanbox.cc/posts/123")).toEqual({
      site: "fanbox",
      account: "mika",
      label: "mika.fanbox.cc",
      profileUrl: "https://mika.fanbox.cc/",
    });
    expect(parseSocialAvatarUrl("https://www.fanbox.cc/@Artist_One/plans")).toMatchObject({
      site: "fanbox",
      account: "artist_one",
      profileUrl: "https://Artist_One.fanbox.cc/",
    });
    expect(parseSocialAvatarUrl("https://www.fanbox.cc/")).toBeNull();
    expect(parseSocialAvatarUrl("https://api.fanbox.cc/creator.get")).toBeNull();

    expect(parseSocialAvatarUrl("https://bsky.app/profile/artist.bsky.social")).toEqual({
      site: "bluesky",
      account: "artist.bsky.social",
      label: "@artist.bsky.social",
      profileUrl: "https://bsky.app/profile/artist.bsky.social",
    });
    expect(parseSocialAvatarUrl("https://bsky.app/profile/did:plc:abc123")?.account).toBe("did:plc:abc123");
    expect(parseSocialAvatarUrl("https://bsky.app/profile/nodot")).toBeNull();

    expect(parseSocialAvatarUrl("https://misskey.io/@ai")).toEqual({
      site: "misskey",
      account: "ai",
      label: "@ai@misskey.io",
      profileUrl: "https://misskey.io/@ai",
    });

    expect(parseSocialAvatarUrl("https://pawoo.net/@pixiv/12345")).toEqual({
      site: "mastodon",
      account: "pawoo.net/@pixiv",
      label: "@pixiv@pawoo.net",
      profileUrl: "https://pawoo.net/@pixiv",
    });
    expect(parseSocialAvatarUrl("https://baraag.net/@demo_user")?.site).toBe("mastodon");
    expect(parseSocialAvatarUrl("https://evil.example/@demo")).toBeNull();

    expect(parseSocialAvatarUrl("https://my-art.tumblr.com/post/1")).toEqual({
      site: "tumblr",
      account: "my-art",
      label: "my-art.tumblr.com",
      profileUrl: "https://my-art.tumblr.com/",
    });
    expect(parseSocialAvatarUrl("https://www.tumblr.com/blog/view/sketchbook/123")?.account).toBe("sketchbook");
    expect(parseSocialAvatarUrl("https://www.tumblr.com/explore")).toBeNull();
    expect(parseSocialAvatarUrl("https://assets.tumblr.com/foo")).toBeNull();
  });

  it("validates and normalizes avatar policies", () => {
    expect(isAvatarPolicy({ autoFetchOnImport: true, order: ["x", "pixiv"] })).toBe(true);
    expect(isAvatarPolicy({ autoFetchOnImport: false, order: [] })).toBe(false);
    expect(isAvatarPolicy({ autoFetchOnImport: true, order: ["pixiv", "pixiv"] })).toBe(false);
    expect(isAvatarPolicy({ autoFetchOnImport: true, order: ["unknown"] })).toBe(false);
    expect(isAvatarPolicy({ autoFetchOnImport: "yes", order: ["pixiv"] })).toBe(false);

    expect(normalizeAvatarPolicy(null)).toEqual({
      autoFetchOnImport: true,
      order: [...DEFAULT_AVATAR_ORDER],
    });
    expect(normalizeAvatarPolicy({ autoFetchOnImport: false, order: ["bad", "x", "x", "pixiv"] })).toEqual({
      autoFetchOnImport: false,
      order: ["x", "pixiv"],
    });
  });
});
