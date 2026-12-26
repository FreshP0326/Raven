import Fastify from "fastify";
import { registerVaultRoutes } from "../src/server/vault-routes.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LibraryProfileStore } from "../src/server/library-profiles.js";
import { LibraryEngineManager } from "../src/server/library-engine-manager.js";
import { transferLibrary, type TransferRequest } from "../src/server/library-transfer.js";
import { readVaultTransfer } from "../src/server/vault/index.js";

let root: string;
let profiles: LibraryProfileStore;
let engine: LibraryEngineManager;
async function eagle(name: string, populated = false) {
  const dir = join(root, name + ".library");
  await mkdir(join(dir, "images"), { recursive: true });
  const folders = populated ? [{ id: "parent", name: "风景", children: [{ id: "child", name: "海边" }] }] : [];
  await writeFile(join(dir, "metadata.json"), JSON.stringify({ folders }));
  await writeFile(join(dir, "mtime.json"), "{}");
  if (populated) for (const id of ["one", "two", "trash"]) {
    const itemDir = join(dir, "images", id + ".info");
    await mkdir(itemDir);
    await writeFile(join(itemDir, "metadata.json"), JSON.stringify({
      id, name: id, ext: "txt", tags: ["蓝"], folders: id === "two" ? [] : ["child"], isDeleted: id === "trash",
    }));
    await writeFile(join(itemDir, id + ".txt"), id);
  }
  return dir;
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "library-copy-"));
  profiles = new LibraryProfileStore(root, await eagle("source", true));
  engine = new LibraryEngineManager(profiles, root, { bypassFreeSpaceCheck: true, readPoolSize: 1 });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue({ code: "ECONNREFUSED" }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await engine.safeEjectIfVault();
  await rm(root, { recursive: true, force: true });
});
function run(otherId: string, selection: TransferRequest["selection"], confirmation?: string) {
  return transferLibrary(profiles, engine, { activeId: profiles.getActive().id, otherId, selection, confirmation }, "http://localhost");
}
it("requires admin access and a matching preview before writing through the HTTP route", async () => {
  const app = Fastify();
  registerVaultRoutes(app, async (req, reply) => {
    if (req.headers["x-raven-admin"] === "1") return true;
    await reply.code(403).send();
    return false;
  }, profiles, engine, { eagleApiUrl: "http://localhost" });
  try {
    const path = await eagle("target");
    const other = await profiles.create(path);
    const payload = { activeId: profiles.getActive().id, otherId: other.id, selection: { kind: "items", ids: ["one"] } };
    const url = "/api/admin/libraries/transfer";
    const headers = { "x-raven-admin": "1" };
    expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(403);
    const preview = await app.inject({ method: "POST", url, headers, payload });
    expect(preview.statusCode).toBe(200);
    expect(await readFile(join(path, "mtime.json"), "utf8")).toBe("{}");
    const confirmation = preview.json<{ confirmation: string }>().confirmation;
    const commit = () => app.inject({ method: "POST", url, headers, payload: { ...payload, confirmation } });
    expect((await commit()).statusCode).toBe(200);
    expect((await commit()).statusCode).toBe(400);
    expect(JSON.parse(await readFile(join(path, "mtime.json"), "utf8")).all).toBe(1);
  } finally {
    await app.close();
  }
});

it("copies subtrees, skips trash and duplicate IDs, checks confirmation and offline guard", async () => {
  const path = await eagle("dest");
  const { id } = await profiles.create(path);
  const folder = { kind: "folder", folderId: "parent" } as const;
  const preview = await run(id, folder);
  expect(preview).toMatchObject({ added: 1, folders: 2 });
  await expect(run(id, folder, "stale")).rejects.toThrow("重新预览");
  vi.mocked(fetch).mockResolvedValueOnce(new Response());
  await expect(run(id, folder, preview.confirmation)).rejects.toThrow("关闭 Eagle");
  await run(id, folder, preview.confirmation);
  expect(await run(id, folder)).toMatchObject({ added: 0, skipped: 1, folders: 0 });
  expect(JSON.parse(await readFile(join(path, "metadata.json"), "utf8")).folders[0].children[0].id).toBe("child");
  for (const dir of [path, profiles.getActive().path!]) {
    expect(await readFile(join(dir, "images/one.info/one.txt"), "utf8")).toBe("one");
  }
  const merge = { kind: "merge" } as const;
  await engine.prepareSwitchForRestart(id);
  const plan = await run("legacy-default", merge);
  expect(plan).toMatchObject({ added: 1, skipped: 1 });
  await run("legacy-default", merge, plan.confirmation);
  expect(JSON.parse(await readFile(join(path, "mtime.json"), "utf8")).all).toBe(2);
});
it("copies Eagle → Vault → Vault → Eagle with stable IDs, tags and folder links", async () => {
  const a = await profiles.createVault(join(root, "a.vault"));
  const b = await profiles.createVault(join(root, "b.vault"));
  const out = await profiles.create(await eagle("out"));
  const items = { kind: "items" as const, ids: ["one", "two"] };
  await run(a.id, items, (await run(a.id, items)).confirmation);
  await engine.prepareSwitchForRestart(b.id);
  await engine.mountActiveIfVault();
  const merge = { kind: "merge" } as const;
  await run(a.id, merge, (await run(a.id, merge)).confirmation);
  expect(await run(a.id, merge)).toMatchObject({ added: 0, skipped: 2 });
  expect(readVaultTransfer(b.path!, false).items.get("one")?.item).toMatchObject({ tags: ["蓝"], folders: ["child"] });
  await run(out.id, items, (await run(out.id, items)).confirmation);
  expect(await readFile(join(out.path!, "images/one.info/one.txt"), "utf8")).toBe("one");
  expect(JSON.parse(await readFile(join(out.path!, "images/one.info/metadata.json"), "utf8"))).toMatchObject({ tags: ["蓝"], folders: ["child"] });
}, 30000);
