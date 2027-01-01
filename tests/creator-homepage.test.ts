import { afterEach, expect, it, vi } from "vitest";
import { lookupHomepageProfile, matchHomepage } from "../src/server/creator-lookup.js";
import * as network from "../src/server/network-settings.js";
import * as accounts from "../src/server/site-accounts.js";

const homepage = "https://x.com/ma_tsukasa";
const gel = { provider: "gelbooru", tag: "artist_tag" };
const dan = { provider: "danbooru", tag: "artist_tag" };

function mockSites(gelResponse: "artist" | "other" | "offline") {
  vi.spyOn(accounts, "getGalleryDlCredentials").mockResolvedValue({});
  vi.spyOn(accounts, "readSiteAccounts").mockResolvedValue({
    version: 1, gelbooru: { apiKey: "test", login: "test", updatedAt: 0 },
  });
  return vi.spyOn(network, "rawProxiedFetch").mockImplementation(async input => {
    const url = new URL(input);
    if (url.hostname === "danbooru.donmai.us") {
      expect(url.searchParams.get("search[url_matches]")).toBe(homepage);
      return Response.json([{ id: 12, name: dan.tag }]);
    }
    expect(url.hostname).toBe("gelbooru.com");
    expect(url.searchParams.get("names") ?? url.searchParams.get("name_pattern")).toBe(dan.tag);
    if (gelResponse === "offline") throw new Error("offline");
    return Response.json({ tag: [{ name: dan.tag, type: gelResponse === "artist" ? 1 : 0 }] });
  });
}

afterEach(() => { vi.restoreAllMocks(); });

it("keeps full names and active public links only for an unambiguous homepage match", async () => {
  const artist = {
    id: 413756, name: "haidao_mao", other_names: ["Ya2607520948", "xinjinjumin9451525", "海盗猫", "海盗猫HDM", "A", "B"],
    urls: [{ url: "https://space.bilibili.com/439963852" }, { url: "https://x.com/old", is_active: false },
      { url: "https://user:pass@example.org" }, { url: "javascript:alert(1)" }],
  };
  const x = "https://x.com/ya2607520948";
  mockSites("other").mockImplementation(async input => {
    const params = new URL(input).searchParams;
    expect(params.get("only")).toContain("urls");
    expect(params.get("search[url_matches]")).toBe(x);
    return Response.json([artist, { id: 2, name: "another_artist" }]);
  });
  expect(await lookupHomepageProfile(x)).toBeUndefined();
  expect(await lookupHomepageProfile(x, artist.name)).toEqual({
    id: "413756", tag: artist.name, aliases: artist.other_names, urls: ["https://space.bilibili.com/439963852"],
  });
});

it("orders verified artist tags by the active download policy", async () => {
  mockSites("artist");
  expect(await matchHomepage(homepage, ["gelbooru"])).toMatchObject({ candidates: [gel, dan], preferred: gel });
  expect(await matchHomepage(homepage, ["danbooru", "gelbooru"])).toMatchObject({ preferred: dan });
});

it("keeps excluded sites available for manual selection without silently switching to them", async () => {
  mockSites("other");
  expect(await matchHomepage(homepage, ["gelbooru"])).toEqual({ candidates: [dan], preferred: null });
});

it("reports unavailable verification separately from no match", async () => {
  mockSites("offline");
  expect(await matchHomepage(homepage, ["gelbooru"])).toMatchObject({ preferred: null, warning: "Gelbooru 核验失败" });
});
