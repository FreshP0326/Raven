import { describe, expect, it } from "vitest";
import {
  classifyDesktopWindowOpen,
  classifyMediaWindowNavigation,
} from "../scripts/raven-desktop-links.mjs";

const LOCAL_URL = "http://127.0.0.1:4177";

describe("classifyDesktopWindowOpen", () => {
  it("preserves query parameters and opens only recognized media routes in the authenticated window", () => {
    const avatar = "/media/creator-avatar/" + "a".repeat(64);
    for (const path of [
      "/media/ITEM100/original?v=123", "/media/ITEM100/original?v=123&deleted=1",
      "/media/ITEM100/preview", "/media/ITEM100/preview.webp?v=123",
      "/media/ITEM100/thumbnail", "/media/ITEM100/thumbnail.webp?v=123&thumb=2",
      avatar, avatar + ".webp",
    ]) {
      const url = LOCAL_URL + path;
      expect(classifyDesktopWindowOpen(url, LOCAL_URL), path).toEqual({ action: "media-window", url });
    }
  });

  it("downloads originals from the library or trash", () => {
    for (const query of ["", "?deleted=1"]) {
      const url = LOCAL_URL + "/media/ITEM100/download" + query;
      expect(classifyDesktopWindowOpen(url, LOCAL_URL)).toEqual({ action: "download", url });
    }
  });

  it("sends cross-origin media URLs and same-origin non-media routes to external", () => {
    expect(classifyDesktopWindowOpen("https://example.com/media/ITEM100/original?v=1", LOCAL_URL)).toEqual({
      action: "external",
      url: "https://example.com/media/ITEM100/original?v=1",
    });
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/`, LOCAL_URL)).toEqual({
      action: "external",
      url: `${LOCAL_URL}/`,
    });
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/api/items`, LOCAL_URL)).toEqual({
      action: "external",
      url: `${LOCAL_URL}/api/items`,
    });
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/share/tok`, LOCAL_URL)).toEqual({
      action: "external",
      url: `${LOCAL_URL}/share/tok`,
    });
    expect(classifyDesktopWindowOpen("https://example.com/page", LOCAL_URL)).toEqual({
      action: "external",
      url: "https://example.com/page",
    });
  });

  it("does not treat path traversal attempts as media-window or download", () => {
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/media/../api/original`, LOCAL_URL).action).toBe("external");
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/media/%2e%2e/original`, LOCAL_URL).action).toBe("external");
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/media/a%2fb/download`, LOCAL_URL).action).toBe("external");
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/media/a%5cb/original`, LOCAL_URL).action).toBe("external");
  });

  it("ignores non-HTTP(S), malformed, and credentialed URLs", () => {
    expect(classifyDesktopWindowOpen("javascript:alert(1)", LOCAL_URL)).toEqual({ action: "ignore" });
    expect(classifyDesktopWindowOpen("file:///etc/passwd", LOCAL_URL)).toEqual({ action: "ignore" });
    expect(classifyDesktopWindowOpen("data:text/html,hi", LOCAL_URL)).toEqual({ action: "ignore" });
    expect(classifyDesktopWindowOpen("not a url", LOCAL_URL)).toEqual({ action: "ignore" });
    expect(classifyDesktopWindowOpen("http://user:pass@127.0.0.1:4177/media/ITEM100/original", LOCAL_URL)).toEqual({
      action: "ignore",
    });
  });

  it("falls back to external when localUrl is missing", () => {
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/media/ITEM100/original`, null)).toEqual({
      action: "external",
      url: `${LOCAL_URL}/media/ITEM100/original`,
    });
    expect(classifyDesktopWindowOpen(`${LOCAL_URL}/media/ITEM100/download`, undefined)).toEqual({
      action: "external",
      url: `${LOCAL_URL}/media/ITEM100/download`,
    });
  });
});

describe("classifyMediaWindowNavigation", () => {
  const allowedUrl = `${LOCAL_URL}/media/ITEM100/original?v=123`;

  it("allows reloading the exact same allowed URL", () => {
    expect(classifyMediaWindowNavigation(allowedUrl, allowedUrl, LOCAL_URL)).toEqual({ action: "allow" });
  });

  it("blocks navigating to any other same-origin URL", () => {
    expect(classifyMediaWindowNavigation(`${LOCAL_URL}/`, allowedUrl, LOCAL_URL)).toEqual({ action: "block" });
    expect(classifyMediaWindowNavigation(`${LOCAL_URL}/api/items`, allowedUrl, LOCAL_URL)).toEqual({ action: "block" });
    expect(classifyMediaWindowNavigation(`${LOCAL_URL}/media/OTHER/original?v=1`, allowedUrl, LOCAL_URL)).toEqual({
      action: "block",
    });
  });

  it("routes external HTTP(S) URLs to external", () => {
    expect(classifyMediaWindowNavigation("https://example.com/doc", allowedUrl, LOCAL_URL)).toEqual({
      action: "external",
      url: "https://example.com/doc",
    });
  });

  it("blocks non-HTTP(S), malformed, and credentialed URLs", () => {
    expect(classifyMediaWindowNavigation("javascript:alert(1)", allowedUrl, LOCAL_URL)).toEqual({ action: "block" });
    expect(classifyMediaWindowNavigation("file:///tmp/a.png", allowedUrl, LOCAL_URL)).toEqual({ action: "block" });
    expect(classifyMediaWindowNavigation("not a url", allowedUrl, LOCAL_URL)).toEqual({ action: "block" });
    expect(classifyMediaWindowNavigation("https://u:p@example.com/doc", allowedUrl, LOCAL_URL)).toEqual({
      action: "block",
    });
  });
});
