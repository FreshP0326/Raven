// Runs an isolated Eagle API fixture and Viewer. No installed Eagle library is used.
// Build this checkout first, then run: node scripts/media-import-fixture.mjs
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, copyFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, extname, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import sharp from "sharp";
import { writePsdBuffer } from "ag-psd";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const base = await mkdtemp(join(tmpdir(), "viewer-import-proof-"));
const library = join(base, "Fixture.library");
const sources = join(base, "sources");
const data = join(base, "viewer-data");
const appPort = Number(process.env.IMPORT_FIXTURE_PORT || 4189);
const eaglePort = Number(process.env.IMPORT_FIXTURE_EAGLE_PORT || 4191);
const folders = [{ id: "FOLDERROOT01", name: "角色设定", children: [] }];
const items = [];
const operations = [];
const controls = { offline: false, mismatch: false, delayMs: 0, failName: "", disconnectAfterImport: false };
let revision = Date.now();
await mkdir(join(library, "images"), { recursive: true });
await mkdir(join(base, "Other.library"), { recursive: true });
await mkdir(join(sources, "参考资料", "配色"), { recursive: true });
await mkdir(join(sources, "空文件夹"), { recursive: true });
await mkdir(data, { recursive: true });

const svg = (color) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><rect width="480" height="320" fill="${color}"/><circle cx="340" cy="80" r="42" fill="#f0cfb5"/><path d="M0 280 160 75 340 320H0Z" fill="#4f9292"/><path d="m160 320 180-195 140 195" fill="#1a454f"/></svg>`);
const png = await sharp(svg("#162d43")).png().toBuffer();
await writeFile(join(sources, "海岸配色.png"), png);
await writeFile(join(sources, "参考资料", "场景.png"), png);
await writeFile(join(sources, "参考资料", "配色", "色卡.png"), png);
await writeFile(join(sources, "不支持.exe"), "not executable, unsupported fixture");
const rgba = new Uint8ClampedArray(120 * 80 * 4);
for (let i = 0; i < rgba.length; i += 4) rgba.set([90, 170, 185, 255], i);
await writeFile(join(sources, "角色立绘.psd"), writePsdBuffer({ width: 120, height: 80, imageData: { width: 120, height: 80, data: rgba } }));
await writeFile(join(sources, "损坏合成预览.psd"), Buffer.from("8BPS invalid fixture"));

async function persist() {
  revision = Math.max(Date.now(), revision + 1);
  await writeFile(join(library, "metadata.json"), JSON.stringify({ folders, modificationTime: revision }));
  await writeFile(join(library, "mtime.json"), JSON.stringify({ all: items.length, ...Object.fromEntries(items.map((x) => [x.id, x.modificationTime])) }));
  await writeFile(join(base, "operations.json"), JSON.stringify(operations, null, 2));
}

async function addItem(source, name, folderId) {
  const id = `ITEM${randomUUID().replaceAll("-", "").slice(0, 14)}`;
  const ext = extname(source).slice(1).toLowerCase();
  const itemName = name;
  const dir = join(library, "images", `${id}.info`);
  await mkdir(dir);
  await copyFile(source, join(dir, `${itemName}.${ext}`));
  await writeFile(join(dir, `${itemName}_thumbnail.png`), png);
  const dimensions = ext === "psd" ? { width: 120, height: 80 } : { width: 480, height: 320 };
  const item = { id, name: itemName, ext, size: (await stat(source)).size, ...dimensions, folders: folderId ? [folderId] : [], tags: [], btime: Date.now(), mtime: Date.now(), modificationTime: ++revision, hasThumbnail: true };
  await writeFile(join(dir, "metadata.json"), JSON.stringify(item));
  items.push(item);
  await persist();
  return id;
}
await addItem(join(sources, "海岸配色.png"), "已有插画", "FOLDERROOT01");

function findFolder(id, nodes = folders) {
  for (const folder of nodes) {
    if (folder.id === id) return folder;
    const child = findFolder(id, folder.children);
    if (child) return child;
  }
  return null;
}
const fake = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${eaglePort}`);
  function send(value, status = 200) { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); }
  try {
    let body = {};
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    }
    if (url.pathname === "/__control") { Object.assign(controls, body); return send(controls); }
    if (url.pathname === "/__stop_eagle") { send({ ok: true }); fake.close(); return; }
    if (url.pathname === "/__state") return send({ base, library, sources, data, folders, items, operations, controls });
    if (controls.offline) return send({ status: "error", message: "Fixture Eagle is offline" }, 503);
    if (url.pathname === "/api/library/info") return send({ status: "success", data: { library: { path: controls.mismatch ? join(base, "Other.library") : library, name: "Fixture" }, folders } });
    if (url.pathname === "/api/folder/list") return send({ status: "success", data: folders });
    if (url.pathname === "/api/item/list") {
      const folder = url.searchParams.get("folders");
      const found = folder ? items.filter((x) => x.folders.includes(folder)) : items;
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || 1000);
      return send({ status: "success", data: found.slice(offset, offset + limit) });
    }
    if (url.pathname === "/api/folder/create") {
      const parent = body.parent ? findFolder(body.parent) : null;
      if (body.parent && !parent) return send({ status: "error" }, 400);
      const folder = { id: `FOLDER${randomUUID().replaceAll("-", "").slice(0, 10)}`, name: body.folderName, children: [] };
      (parent ? parent.children : folders).push(folder);
      operations.push({ kind: "folder", folderName: body.folderName, parent: body.parent || null, id: folder.id });
      await persist();
      return send({ status: "success", data: folder });
    }
    if (url.pathname === "/api/item/moveToTrash") {
      for (const id of body.itemIds) {
        const item = items.find((entry) => entry.id === id);
        if (!item) return send({ status: "error" }, 404);
        item.isDeleted = true;
        item.modificationTime = ++revision;
        await writeFile(join(library, "images", `${id}.info`, "metadata.json"), JSON.stringify(item));
      }
      operations.push({ kind: "trash", itemIds: body.itemIds });
      await persist();
      return send({ status: "success" });
    }
    if (url.pathname === "/api/item/addFromPath") {
      if (!resolve(body.path).startsWith(resolve(data) + "/") && !resolve(body.path).startsWith(resolve(data) + "\\")) throw new Error("Fixture refuses files outside isolated Viewer data directory");
      if (body.folders !== undefined) return send({ status: "error", message: "Use documented folderId" }, 400);
      if (body.folderId && !findFolder(body.folderId)) return send({ status: "error" }, 400);
      if (controls.delayMs) await new Promise((r) => setTimeout(r, controls.delayMs));
      if (controls.failName && body.name.includes(controls.failName)) return send({ status: "error", message: "Fixture failure" });
      const id = await addItem(body.path, body.name, body.folderId);
      operations.push({ kind: "item", name: body.name, folderId: body.folderId || null, id });
      await persist();
      if (controls.disconnectAfterImport) { res.destroy(); return; }
      return send({ status: "success" });
    }
    send({ status: "error", message: "Unknown fixture endpoint" }, 404);
  } catch (error) { send({ status: "error", message: String(error) }, 500); }
});
await new Promise((resolve, reject) => { fake.once("error", reject); fake.listen(eaglePort, "127.0.0.1", resolve); });
const log = await import("node:fs").then(({ createWriteStream }) => createWriteStream(join(base, "viewer.log")));
const child = spawn(process.execPath, ["dist-server/index.js"], {
  cwd,
  env: { ...process.env, HOST: "127.0.0.1", PORT: String(appPort), EAGLE_API_URL: `http://127.0.0.1:${eaglePort}`, EAGLE_LIBRARY_PATH: library, DATA_DIR: data, LIBRARY_SNAPSHOT_PATH: join(data, "snapshot.json"), VIEWER_PASSWORD: "import-fixture-only", ADMIN_PASSWORD: "import-fixture-only", GUEST_PASSWORD: "import-fixture-guest", GUEST_FOLDER_NAME: "角色设定", SESSION_SECRET: "isolated-import-fixture-secret-not-for-real-use", PUBLIC_URL: "", SECURE_COOKIES: "false", LOG_LEVEL: "warn" },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
child.stdout.pipe(log); child.stderr.pipe(log);
const artifact = { base, library, sources, data, appPort, eaglePort, appPid: child.pid, password: "import-fixture-only" };
await mkdir(join(cwd, ".audit"), { recursive: true });
await writeFile(join(cwd, ".audit", "fixture.json"), JSON.stringify(artifact, null, 2));
console.log(JSON.stringify({ ...artifact, password: "fixture-only credential in scripts/media-import-fixture.mjs" }));
let closed = false;
function stop() { if (closed) return; closed = true; child.kill(); fake.close(); log.end(); }
process.once("SIGINT", stop); process.once("SIGTERM", stop);
child.once("exit", (code) => { if (!closed) { stop(); process.exitCode = code || 0; } });
