import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VaultApplicationService } from "../src/server/vault/index.js";
import { PublicationBackfill, publicationSource, tweetTime } from "../src/server/publication-backfill.js";
import { publicationLookup } from "../src/server/creator-gallery.js";

let root: string;
let vault: VaultApplicationService;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "raven-dates-"));
  vi.stubEnv("DATA_DIR", root);
  vault = new VaultApplicationService({ backupsParentDir: join(root, "backups"), readPoolSize: 1, bypassFreeSpaceCheck: true });
  await vault.mount(join(root, "test.vault"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await vault.safeEject();
  await rm(root, { recursive: true, force: true });
});

async function insert(name: string, sourceUrl: string) {
  const sourcePath = join(root, name + ".png");
  await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: name.charCodeAt(0), g: 22, b: 33 } } })
    .png().toFile(sourcePath);
  return vault.importFile({ name, sourcePath, sourceUrl, ext: "png", width: 16, height: 16 });
}

it("resumes only missing dates, deduplicates pages and never follows arbitrary URLs", async () => {
  expect(publicationSource("", "pixiv:123:p0")).toEqual({ site: "pixiv", id: "123" });
  expect(publicationSource("https://fakepixiv.net/artworks/10", null)).toBeUndefined();
  expect(tweetTime("12345")).toBeUndefined();
  const timestamp = Date.UTC(2022, 1, 3);
  const tweet = String(BigInt(timestamp - 1288834974657) << 22n);
  expect(tweetTime(tweet)).toBe(timestamp);
  await insert("a", "https://x.com/i/web/status/" + tweet);
  await insert("b", "https://www.pixiv.net/artworks/42");
  await insert("c", "https://www.pixiv.net/en/artworks/42");
  await insert("d", "https://example.test/artworks/42");
  await insert("e", "https://gelbooru.com/index.php?page=post&s=view&id=34");
  const fetchMock = vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (url.hostname === "www.pixiv.net") return Response.json({ body: { id: "42", createDate: "2024-01-01T00:00:00Z" } });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const task = new PublicationBackfill(() => vault);
  task.start(vault);
  task.start(vault);
  await vi.waitFor(() => expect(task.status(vault)).toMatchObject({
    state: "completed", checked: 5, updated: 3, missing: 1, unsupported: 1,
  }), { timeout: 5000 });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect((await vault.searchAssets({ limit: 5, sort: "published", sortOrder: "asc" })).items[0].name).toBe("a");
  fetchMock.mockImplementation(async () => Response.json({ post: [{ id: 34, created_at: "2020-01-01T00:00:00Z" }] }));
  task.start(vault);
  await vi.waitFor(() => expect(task.status(vault)).toMatchObject({ state: "completed", checked: 2, updated: 1 }), { timeout: 5000 });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(new URL(fetchMock.mock.calls[2][0]).searchParams.get("id")).toBe("34");
});

it("batches only requested metadata and matches by id", async () => {
  const requests: URL[] = [];
  vi.stubGlobal("fetch", async (input: URL | string) => {
    const url = new URL(input);
    requests.push(url);
    return url.hostname === "www.pixiv.net"
      ? Response.json({ body: { works: { 11: { createDate: "2020-02-01" }, 12: { createDate: "2020-03-01" } } } })
      : Response.json([{ id: 21, created_at: "2021-01-01" }, { id: 22, created_at: "bad" }, { id: 23, created_at: "2020-01-01" }]);
  });
  const lookup = await publicationLookup(await vault.creatorSettings(), new AbortController().signal);
  expect((await lookup("pixiv", ["11", "12"], "123")).dates.size).toBe(2);
  expect((await lookup("danbooru", ["21", "22"])).dates).toEqual(new Map([["21", Date.parse("2021-01-01")]]));
  expect(requests).toHaveLength(2);
  expect(requests[0].searchParams.getAll("ids[]")).toEqual(["11", "12"]);
  expect(requests[1].searchParams.get("tags")).toBe("id:21,22");
  vi.stubGlobal("fetch", async (input: URL | string) => new URL(input).pathname.endsWith("/profile/illusts")
    ? Response.json({ body: { works: { 11: { createDate: "2020-02-01" } } } })
    : new Response(null, { status: 403 }));
  const partial = await lookup("pixiv", ["11", "12"], "123");
  expect(partial.dates.get("11")).toBe(Date.parse("2020-02-01"));
  expect(partial.failed.has("12")).toBe(true);
});

it("discards in-flight replies after stop or library switch", async () => {
  await insert("p", "https://www.pixiv.net/artworks/42");
  for (const stop of [true, false]) {
    let current: VaultApplicationService | null = vault;
    let finish: (() => void) | undefined;
    const task = new PublicationBackfill(() => current, async () => async () =>
      new Promise<{ dates: Map<string, number>; failed: Set<string> }>(resolve => {
        finish = () => resolve({ dates: new Map([["42", 123]]), failed: new Set() });
      }));
    task.start(vault);
    await vi.waitFor(() => expect(finish).toBeDefined());
    if (stop) task.stop(vault);
    else current = null;
    finish!();
    await vi.waitFor(() => expect(task.status(vault).state).toBe("stopped"));
    expect((await vault.publicationCandidates(0)).rows).toHaveLength(1);
  }
});
