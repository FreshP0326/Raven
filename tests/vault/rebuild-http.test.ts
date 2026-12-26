import Fastify from "fastify";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { LibraryProfileStore } from "../../src/server/library-profiles.js";
import { LibraryEngineManager } from "../../src/server/library-engine-manager.js";
import { registerRebuildRoutes } from "../../src/server/vault-rebuild.js";
import { VaultApplicationService } from "../../src/server/vault/index.js";

it("rebuilds from a checked backup without a mounted source, only with local admin confirmation", async () => {
  const root = await mkdtemp(join(tmpdir(), "vault-rebuild-"));
  const app = Fastify();
  const data = join(root, "data");
  const profiles = new LibraryProfileStore(data, null);
  const engine = new LibraryEngineManager(profiles, data);
  const vault = new VaultApplicationService({ backupsParentDir: join(root, "snapshots"), bypassFreeSpaceCheck: true, readPoolSize: 1 });
  const original = join(root, "source.vault");
  const paths = { source: join(root, "外部 备份"), destination: join(root, "恢复 新库.vault") };
  const url = "/api/admin/vault/rebuild";
  registerRebuildRoutes(app, async (req, reply) => {
    if (req.headers["x-admin"]) return true;
    await reply.code(401).send();
    return false;
  }, profiles, engine);
  const headers = { host: "127.0.0.1:4178", "x-admin": "yes" };
  try {
    await vault.mount(original);
    const file = join(root, "image.png");
    await writeFile(file, "fixture");
    await vault.importFile({ sourcePath: file, name: "图片", ext: "png" });
    await vault.createSnapshot("manual");
    await vault.runExternalBackup(paths.source);
    await vault.safeEject();
    await rm(original, { recursive: true });
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers, remoteAddress: "192.168.0.2" })).statusCode).toBe(403);
    const check = await app.inject({ method: "POST", url, headers, payload: paths });
    expect(check.statusCode).toBe(200);
    const payload = { ...paths, confirmation: "REBUILD", fingerprint: "stale" };
    expect((await app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(409);
    payload.fingerprint = check.json().fingerprint;
    expect((await app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(202);
    await expect.poll(async () => (await app.inject({ url, headers })).json().phase, { timeout: 8000 }).toBe("completed");
    expect((await profiles.validatePath(paths.destination)).valid).toBe(true);
  } finally {
    await app.close();
    await vault.safeEject().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 20000);
