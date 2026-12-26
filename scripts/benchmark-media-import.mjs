// Build first. Uses only fresh temporary libraries and an ephemeral loopback server.
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, cpus, freemem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
const { fetch } = globalThis;
import Fastify from "fastify";
import sharp from "sharp";
import { ImportService } from "../dist-server/import-service.js";
import { registerImportRoutes } from "../dist-server/import-routes.js";
import { ViewerDatabase } from "../dist-server/db.js";
import { EagleIndexer } from "../dist-server/indexer.js";

const png = await sharp(randomBytes(768 * 512 * 3), { raw: { width: 768, height: 512, channels: 3 } }).png().toBuffer();
const expectedHash = createHash("sha256").update(png).digest("hex");
const runs = [];
for (let run = 0; run < 5; run++) {
  const root = await mkdtemp(join(tmpdir(), "viewer-bulk-benchmark-"));
  const library = join(root, "Benchmark.library");
  const data = join(root, "viewer-data");
  await mkdir(join(library, "images"), { recursive: true });
  await mkdir(data);
  await writeFile(join(library, "metadata.json"), JSON.stringify({ folders: [{ id: "TARGET", name: "目标", children: [] }] }));
  await writeFile(join(library, "mtime.json"), JSON.stringify({ all: 0 }));
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const apiUrl = `http://127.0.0.1:${probe.address().port}`;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const app = Fastify({ logger: false });
  const db = new ViewerDatabase(join(data, "viewer.sqlite"));
  const indexer = new EagleIndexer(db, apiUrl, library, app.log);
  const service = new ImportService(apiUrl, () => library, data, () => "benchmark");
  registerImportRoutes(app, async () => true, service, () => "benchmark", db);
  try {
    await indexer.start();
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const request = async (path, options) => {
      const response = await fetch(`${address}${path}`, options);
      const body = await response.json();
      assert.ok(response.ok, JSON.stringify(body));
      return body;
    };
    const started = performance.now();
    const { batchId } = await request("/api/admin/import/batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ profileId: "benchmark", folderId: "TARGET" }) });
    let next = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (;;) {
        const i = next++;
        if (i >= 100) return;
        const response = await request(`/api/admin/import/batch/${batchId}/file`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-import-name": `image-${i}.png`, "x-import-relative-path": `Set${i % 5}/Nested/image-${i}.png` },
          body: png,
        });
        assert.equal(response.outcome, "staged");
      }
    }));
    const uploadedAt = performance.now();
    const result = await request(`/api/admin/import/batch/${batchId}/complete`, { method: "POST" });
    assert.equal(result.outcome, "completed");
    const committedAt = performance.now();
    const waitIdle = async () => {
      const deadline = performance.now() + 30_000;
      while (indexer.isBusy()) {
        assert.ok(performance.now() < deadline, "index sync timed out");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await waitIdle();
    assert.equal(indexer.startManualSync().started, true);
    await waitIdle();
    const indexedAt = performance.now();
    assert.equal(db.countItems(), 100);
    const directories = (await readdir(join(library, "images"))).filter((name) => name.endsWith(".info"));
    assert.equal(directories.length, 100);
    for (const dir of directories) {
      const metadata = JSON.parse(await readFile(join(library, "images", dir, "metadata.json"), "utf8"));
      const bytes = await readFile(join(library, "images", dir, `${metadata.name}.png`));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), expectedHash);
      assert.equal(metadata.folders.length, 1);
    }
    const metadata = JSON.parse(await readFile(join(library, "metadata.json"), "utf8"));
    assert.equal(metadata.folders.length, 1);
    assert.equal(metadata.folders[0].children.length, 5);
    runs.push({ uploadMs: uploadedAt - started, commitMs: committedAt - uploadedAt, indexMs: indexedAt - committedAt, totalMs: indexedAt - started, imported: 100, failures: 0 });
    await request(`/api/admin/import/batch/${batchId}`, { method: "DELETE" });
  } finally {
    await indexer.stop();
    await app.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
}
const totals = runs.map((run) => run.totalMs).sort((a, b) => a - b);
const report = { recordedAt: new Date().toISOString(), node: process.version, cores: cpus().length, freeMemoryBytes: freemem(), fileCount: 100, bytesPerFile: png.length, transport: "real HTTP loopback, six workers, offline library, includes index sync; excludes browser, auth and preview generation", runs, medianMs: totals[2], minMs: totals[0], maxMs: totals.at(-1) };
await mkdir(".audit", { recursive: true });
await writeFile(".audit/media-bulk-benchmark.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
