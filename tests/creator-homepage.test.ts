import { afterEach, expect, it, vi } from "vitest";
import { matchHomepage } from "../src/server/creator-lookup.js";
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
