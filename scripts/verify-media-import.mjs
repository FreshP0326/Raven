// Run against scripts/media-import-fixture.mjs, never an installed library.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

const fixture = JSON.parse(await readFile(".audit/fixture.json", "utf8"));
const origin = `http://127.0.0.1:${fixture.appPort}`;
const eagle = `http://127.0.0.1:${fixture.eaglePort}`;
const passed = [];
function check(name) { passed.push(name); console.log(`PASS ${name}`); }
async function request(path, { cookie, body, headers, ...options } = {}) {
  const response = await fetch(origin + path, {
    ...options,
    headers: { "x-raven-admin": "1", Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, data: text ? JSON.parse(text) : null };
}
async function login(password) {
  const result = await request("/api/auth/login", { method: "POST", body: { password } });
  assert.equal(result.status, 200);
  return result.headers.get("set-cookie").split(";")[0];
}
async function control(body) {
  await fetch(eagle + "/__control", { method: "POST", body: JSON.stringify(body) });
}
async function state() { return (await fetch(eagle + "/__state")).json(); }
const admin = await login("import-fixture-only");
const guest = await login("import-fixture-guest");
const library = await request("/api/library", { cookie: admin });
const profileId = library.data.profileId;
assert.ok(profileId, "library profile identity is exposed");
async function batch(folderId = "FOLDERROOT01", cookie = admin, extra = {}) {
  return request("/api/admin/import/batch", { method: "POST", cookie, body: { profileId, folderId }, ...extra });
}
// Raw uploads intentionally use the HTTP boundary, including its auth headers.
async function rawUpload(batchId, name, relativePath = name, source = "海岸配色.png") {
  const bytes = await readFile(join(fixture.sources, source));
  const response = await fetch(`${origin}/api/admin/import/batch/${batchId}/file`, {
    method: "POST", headers: { Cookie: admin, Origin: origin, "x-raven-admin": "1", "Content-Type": "application/octet-stream", "x-import-name": encodeURIComponent(name), "x-import-relative-path": encodeURIComponent(relativePath) }, body: bytes,
  });
  return { status: response.status, data: await response.json() };
}
async function cancel(batchId) { return request(`/api/admin/import/batch/${batchId}`, { method: "DELETE", cookie: admin }); }

assert.equal((await batch(undefined, guest)).status, 403);
assert.equal((await batch(undefined, undefined, { cookie: undefined })).status, 401);
assert.equal((await batch(undefined, admin, { headers: { Origin: "https://elsewhere.invalid" } })).status, 403);
assert.equal((await batch(undefined, admin, { headers: { "x-raven-admin": "0" } })).status, 403);
const share = await request("/api/admin/shares", { method: "POST", cookie: admin, body: { name: "Isolated import proof", rootFolderId: "FOLDERROOT01", expiresAt: null, allowOriginalDownload: true } });
assert.equal(share.status, 201);
const shareSession = await request(`/api/share/${share.data.token}/session`, { method: "POST", body: {} });
const shareCookie = shareSession.headers.get("set-cookie").split(";")[0];
assert.equal((await batch(undefined, shareCookie)).status, 403);
check("anonymous, guest, share, cross-origin and missing write-header requests cannot import");

const created = await batch();
assert.equal(created.status, 201);
const id = created.data.batchId;
assert.ok(id);
assert.equal((await rawUpload(id, "HTTP-PNG.png")).data.outcome, "completed");
assert.equal((await rawUpload(id, "HTTP-PSD.psd", "HTTP-PSD.psd", "角色立绘.psd")).data.outcome, "completed");
assert.equal((await rawUpload(id, "HTTP-PSD-fallback.psd", "HTTP-PSD-fallback.psd", "损坏合成预览.psd")).data.outcome, "completed");
await Promise.all(Array.from({ length: 8 }, (_, i) => rawUpload(id, `同级${i}.png`, `参考资料/配色/同级${i}.png`))).then((results) => results.forEach((x) => assert.equal(x.data.outcome, "completed")));
let current = await state();
const importedPsd = current.items.find((item) => item.name === "HTTP-PSD");
assert.ok(importedPsd);
const original = await readFile(join(fixture.sources, "角色立绘.psd"));
const copy = await readFile(join(fixture.library, "images", `${importedPsd.id}.info`, "HTTP-PSD.psd"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert.equal(hash(copy), hash(original));
assert.equal(current.operations.filter((x) => x.kind === "folder" && x.folderName === "参考资料").length, 1);
assert.equal(current.operations.filter((x) => x.kind === "folder" && x.folderName === "配色").length, 1);
assert.equal(current.items.filter((x) => x.name.startsWith("同级")).length, 8);
check("PNG and original PSD preserved; concurrent siblings share one nested folder hierarchy");

const beforeFailure = current.operations.length;
await control({ mismatch: true });
assert.equal((await rawUpload(id, "WRONG-LIBRARY.png")).data.outcome, "failed");
await control({ mismatch: false, offline: true });
assert.equal((await rawUpload(id, "OFFLINE.png")).data.outcome, "failed");
assert.equal((await request("/api/items", { cookie: admin })).status, 200);
await control({ offline: false, failName: "FAIL" });
assert.equal((await rawUpload(id, "FAIL.png")).data.outcome, "failed");
await control({ failName: "" });
assert.equal((await state()).operations.length, beforeFailure);
check("wrong library, offline API and Eagle failure refuse writes; offline browsing still works");

assert.notEqual((await rawUpload(id, "../escape.png")).data.outcome, "completed");
assert.notEqual((await rawUpload(id, "escape.png", "../escape.png")).data.outcome, "completed");
assert.notEqual((await rawUpload(id, "unsupported.exe")).data.outcome, "completed");
await cancel(id);
assert.notEqual((await rawUpload(id, "CANCELED.png")).data.outcome, "completed");
check("unsafe paths, unsupported types and canceled batches cannot import");

const interrupted = await batch();
const interruptedId = interrupted.data.batchId;
assert.ok(interruptedId);
const bodyStream = Readable.from((async function* () {
  for (let i = 0; i < 20; i++) {
    yield new Uint8Array(64 * 1024);
    await delay(50);
  }
})());
await assert.rejects(fetch(`${origin}/api/admin/import/batch/${interruptedId}/file`, {
  method: "POST", headers: { Cookie: admin, Origin: origin, "x-raven-admin": "1", "Content-Type": "application/octet-stream", "x-import-name": "interrupted.png", "x-import-relative-path": "interrupted.png" },
  body: bodyStream, duplex: "half", signal: AbortSignal.timeout(160),
}));
bodyStream.destroy();
await delay(200);
await cancel(interruptedId);
assert.ok(!(await state()).items.some((item) => item.name === "interrupted"));
assert.equal((await request("/api/health", { cookie: admin })).status, 200);
check("interrupted chunked HTTP upload never reaches Eagle and does not crash the server");

// Allow an explicitly triggered index sync to finish before exercising the existing preview route.
await request("/api/admin/index/sync", { method: "POST", cookie: admin, body: {} });
for (let attempt = 0; attempt < 40; attempt++) {
  const item = await request(`/api/items/${importedPsd.id}`, { cookie: admin });
  if (item.status === 200) break;
  await delay(250);
}
const prepare = await request(`/api/items/${importedPsd.id}/preview/prepare`, { method: "POST", cookie: admin });
assert.ok([200, 202].includes(prepare.status));
let preview = prepare.data;
for (let attempt = 0; attempt < 60 && preview.state !== "ready" && preview.state !== "fallback"; attempt++) {
  await delay(250);
  preview = (await request(`/api/items/${importedPsd.id}/preview/status`, { cookie: admin })).data;
}
assert.equal(preview.state, "ready", JSON.stringify(preview));
const image = await fetch(origin + preview.previewUrl, { headers: { Cookie: admin } });
assert.equal(image.status, 200);
assert.match(image.headers.get("content-type"), /image/);
check("imported PSD is indexed and existing composite-preview endpoint returns an image");

const fallbackItem = (await state()).items.find((item) => item.name === "HTTP-PSD-fallback");
let fallback = (await request(`/api/items/${fallbackItem.id}/preview/prepare`, { method: "POST", cookie: admin })).data;
for (let attempt = 0; attempt < 60 && !["ready", "fallback"].includes(fallback.state); attempt++) {
  await delay(250);
  fallback = (await request(`/api/items/${fallbackItem.id}/preview/status`, { cookie: admin })).data;
}
assert.equal(fallback.state, "fallback");
check("PSD preview failure stays a preview fallback after successful original import");

const staging = await readdir(join(fixture.data, "import-staging"));
assert.equal(staging.length, 0);
check("finished/canceled test batch leaves no staged original files");
const uncertainBatch = (await batch()).data.batchId;
await control({ disconnectAfterImport: true });
const uncertain = await rawUpload(uncertainBatch, "UNCONFIRMED.png");
await control({ disconnectAfterImport: false });
assert.equal(uncertain.data.outcome, "failed");
assert.equal(uncertain.data.uncertain, true);
assert.ok((await state()).items.some((item) => item.name === "UNCONFIRMED"));
const retained = await readdir(join(fixture.data, "import-staging", uncertainBatch));
assert.equal(retained.length, 1);
check("lost Eagle acknowledgement reports uncertainty and retains source instead of unsafe retry");
await writeFile(".audit/http-proof.json", JSON.stringify({ passed, fixture: fixture.base, psdHash: hash(copy), preview }, null, 2));
