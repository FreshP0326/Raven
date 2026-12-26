import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const root = resolve(import.meta.dirname, "../..");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const installerName = `Raven-${version}-win-x64-Setup.exe`;
const installerPath = join(root, "release", installerName);
const shaPath = `${installerPath}.sha256`;

if (process.platform !== "win32") throw new Error("此验收脚本仅支持 Windows");
if (!existsSync(installerPath)) throw new Error(`未找到安装包：${installerPath}`);

const appDataHome = join(process.env.LOCALAPPDATA ?? "", "Raven");
if (!process.env.LOCALAPPDATA) throw new Error("LOCALAPPDATA 未设置");
if (existsSync(appDataHome) || existsSync(join(process.env.LOCALAPPDATA, "Eagle Web"))) {
  throw new Error(`安全中止：检测到已有 Raven 或 Eagle Web 用户数据，拒绝运行静音安装验收以避免影响真实数据`);
}
const runningCheck = execFileSync(
  "powershell.exe",
  ["-NoProfile", "-NonInteractive", "-Command", "if (Get-Process -Name 'Raven','Eagle Web','Vaultrax' -ErrorAction SilentlyContinue) { 'RUNNING' } else { 'STOPPED' }"],
  { encoding: "utf8", windowsHide: true },
).trim();
if (runningCheck === "RUNNING") {
  throw new Error("安全中止：检测到 Raven.exe 正在运行，拒绝执行安装验收");
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSolidPng(width, height, r, g, b) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  row[0] = 0;
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

async function pickFreePort() {
  const srv = createServer();
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  const port = srv.address().port;
  await new Promise((res) => srv.close(res));
  return port;
}

class CookieClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  capture(res) {
    const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      const pair = raw.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  async req(path, options = {}) {
    const headers = { ...(options.headers ?? {}) };
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    const res = await fetch(`${this.baseUrl}${path}`, { ...options, headers });
    this.capture(res);
    return res;
  }
  async json(path, options = {}) {
    const res = await this.req(path, options);
    const body = await res.json().catch(() => null);
    return { status: res.status, body, res };
  }
}

async function waitForHealth(baseUrl, child, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`随包服务提前退出（exit=${child.exitCode}）`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return await res.json();
    } catch {
      // Wait for boot.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("随包服务未在超时内通过 /api/health");
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  try {
    execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    // Already exited.
  }
  await new Promise((res) => {
    if (child.exitCode !== null) return res();
    child.once("exit", () => res());
    setTimeout(res, 5000);
  });
}

function startBundledServer({ nodeExe, serverEntry, appDir, testHome, dataDir, envPath, port, password }) {
  const tmpDir = join(testHome, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  let stderr = "";
  const child = spawn(nodeExe, [serverEntry], {
    cwd: appDir,
    env: {
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      WINDIR: process.env.WINDIR ?? "C:\\Windows",
      COMSPEC: process.env.COMSPEC ?? "C:\\Windows\\System32\\cmd.exe",
      TEMP: tmpDir,
      TMP: tmpDir,
      USERPROFILE: testHome,
      APPDATA: testHome,
      LOCALAPPDATA: testHome,
      PATH: "C:\\Windows\\System32;C:\\Windows",
      HOST: "127.0.0.1",
      PORT: String(port),
      VIEWER_PASSWORD: password,
      ADMIN_PASSWORD: password,
      SESSION_SECRET: "rc3-acceptance-session-secret-0123456789abcdef",
      DATA_DIR: dataDir,
      RAVEN_CONFIG_PATH: envPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
    if (stderr.length > 8000) stderr = stderr.slice(-8000);
  });
  return { child, getStderr: () => stderr };
}

const checks = [];
const record = (name, detail) => {
  checks.push({ name, status: "pass", detail });
  console.log(`[PASS] ${name}: ${detail}`);
};

const actualSha = sha256File(installerPath);
const expectedSha = existsSync(shaPath) ? readFileSync(shaPath, "utf8").trim().split(/\s+/)[0] : "";
assert.equal(actualSha, expectedSha, "安装包 SHA-256 与 .sha256 文件不一致");
const installerSize = statSync(installerPath).size;
record("installer-hash", `${installerName} (${installerSize} bytes, sha256=${actualSha.slice(0, 16)}...)`);

const workRoot = mkdtempSync(join(tmpdir(), "raven-rc3-"));
const dest = join(workRoot, "安装 验收", "Raven");
const testHome = join(workRoot, "isolated-runtime");
const dataDir = join(testHome, "data");
const envPath = join(testHome, ".env");
const vaultDir = join(testHome, "验收图库.vault");
let createdAppDataHome = false;
let activeChild = null;

try {
  // Seed pre-existing %LOCALAPPDATA%\Raven\.env required by /VERYSILENT setup.iss guard
  mkdirSync(join(appDataHome, "data"), { recursive: true });
  createdAppDataHome = true;
  const seedEnv = "HOST=127.0.0.1\r\nPORT=4178\r\nVIEWER_PASSWORD='InitialSeedPassword!123'\r\n";
  const markerText = "rc3-preserve-marker-" + Date.now();
  writeFileSync(join(appDataHome, ".env"), seedEnv, "utf8");
  writeFileSync(join(appDataHome, "data", "upgrade-marker.txt"), markerText, "utf8");

  // 1. Clean silent install into Chinese + space path
  execFileSync(installerPath, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", `/DIR=${dest}`], { windowsHide: true });
  for (const rel of ["Raven.exe", "unins000.exe", "resources/node.exe", "resources/app/dist-server/index.js", "resources/app/dist-client/index.html"]) {
    assert.ok(existsSync(join(dest, rel)), `安装产物缺失: ${rel}`);
  }
  assert.equal(readFileSync(join(appDataHome, ".env"), "utf8"), seedEnv);
  assert.equal(readFileSync(join(appDataHome, "data", "upgrade-marker.txt"), "utf8"), markerText);
  record("silent-install", `安装至中文空格路径并校验随包运行时完整性`);

  // 2. In-place reinstall preserving .env and data/
  execFileSync(installerPath, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", `/DIR=${dest}`], { windowsHide: true });
  assert.equal(readFileSync(join(appDataHome, ".env"), "utf8"), seedEnv);
  assert.equal(readFileSync(join(appDataHome, "data", "upgrade-marker.txt"), "utf8"), markerText);
  record("in-place-reinstall", "同版本覆盖安装后 .env 与 data/ 完整保留");

  // 3. Boot bundled server with stripped PATH (no Node/pnpm/Python/gallery-dl/Git)
  const nodeExe = join(dest, "resources", "node.exe");
  const appDir = join(dest, "resources", "app");
  const serverEntry = join(appDir, "dist-server", "index.js");
  const port = await pickFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const initialAdminPwd = "AdminRc3Pass!2026";
  const rotatedAdminPwd = "RotatedRc3Pass!9876";
  const guestPwd = "GuestRc3Pass!4567";
  const sharePwd = "ShareRc3Pass!2026";
  const xAuthSecret = "rc3_x_auth_token_secret_1234567890abcdef";
  const xCt0Secret = "rc3_x_ct0_token_secret_fedcba0987654321";

  mkdirSync(testHome, { recursive: true });
  writeFileSync(envPath, `HOST=127.0.0.1\nPORT=${port}\nVIEWER_PASSWORD='${initialAdminPwd}'\n`, "utf8");

  const run1 = startBundledServer({ nodeExe, serverEntry, appDir, testHome, dataDir, envPath, port, password: initialAdminPwd });
  activeChild = run1.child;
  const anonHealth = await waitForHealth(baseUrl, run1.child);
  assert.equal(anonHealth.ok, true);
  assert.equal(anonHealth.authenticated, false);
  record("bundled-boot-stripped-path", `无开发工具 PATH 启动随包服务成功 (${baseUrl})`);

  const admin = new CookieClient(baseUrl);
  const loginRes = await admin.json("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: initialAdminPwd }),
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.body.role, "admin");

  const setupFresh = await admin.json("/api/admin/setup-center");
  assert.equal(setupFresh.status, 200);
  assert.equal(setupFresh.body.shouldShowWizard, true);
  assert.equal(setupFresh.body.isFirstRun, true);
  record("p05-first-run", `首次启动识别 shouldShowWizard=true, isFirstRun=true`);

  // Create and activate Vault
  const createdVault = await admin.json("/api/admin/libraries/create-vault", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ path: vaultDir, name: "RC3 验收库" }),
  });
  assert.equal(createdVault.status, 201);
  const vaultProfileId = createdVault.body.profile.id;

  const activate = await admin.json(`/api/admin/libraries/${encodeURIComponent(vaultProfileId)}/activate`, {
    method: "POST",
    headers: { "X-Raven-Admin": "1" },
  });
  assert.equal(activate.status, 202);
  await new Promise((res) => setTimeout(res, 900));
  await stopServer(activeChild);
  activeChild = null;

  // Boot again in Vault-V1 mode
  const run2 = startBundledServer({ nodeExe, serverEntry, appDir, testHome, dataDir, envPath, port, password: initialAdminPwd });
  activeChild = run2.child;
  await waitForHealth(baseUrl, run2.child);

  const login2 = await admin.json("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: initialAdminPwd }),
  });
  assert.equal(login2.status, 200);
  const authHealth = await admin.json("/api/health");
  assert.equal(authHealth.body.engine, "vault-v1");
  assert.equal(authHealth.body.ok, true);
  record("vault-activate", `切换并挂载 Vault-V1 原生图库成功`);

  // Create Folder A and Folder B + import valid PNGs
  const folderA = await admin.json("/api/folders", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ name: "公开画集A" }),
  });
  const folderB = await admin.json("/api/folders", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ name: "私密目录B" }),
  });
  assert.equal(folderA.status, 201);
  assert.equal(folderB.status, 201);
  const folderAId = folderA.body.id;
  const folderBId = folderB.body.id;

  const pngA = makeSolidPng(32, 32, 60, 140, 220).toString("base64");
  const pngB = makeSolidPng(32, 32, 220, 80, 90).toString("base64");
  const impA = await admin.json("/api/vault/import", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ dataBase64: pngA, name: "sample-a", ext: "png", folderUids: [folderAId] }),
  });
  const impB = await admin.json("/api/vault/import", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ dataBase64: pngB, name: "sample-b", ext: "png", folderUids: [folderBId] }),
  });
  assert.equal(impA.status, 201, `import A failed: ${JSON.stringify(impA.body)}`);
  assert.equal(impB.status, 201, `import B failed: ${JSON.stringify(impB.body)}`);
  const itemAId = impA.body.item.uid ?? impA.body.item.assetUid ?? impA.body.item.id;
  const itemBId = impB.body.item.uid ?? impB.body.item.assetUid ?? impB.body.item.id;
  assert.ok(itemAId && itemBId, `missing imported ids: ${JSON.stringify(impA.body)}`);

  for (const kind of ["thumbnail", "preview", "original"]) {
    const r = await admin.req(`/media/${encodeURIComponent(itemAId)}/${kind}`);
    assert.equal(r.status, 200, `admin media ${kind} failed with ${r.status}`);
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.ok(bytes.length > 0, `admin media ${kind} empty`);
  }
  record("vault-import-and-media", "创建双目录、导入合成 PNG 并验证缩略图/预览/原图");

  // P01 + P02: network settings, graceful missing gallery-dl, encrypted site account
  const netSave = await admin.json("/api/admin/network-settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ proxyMode: "direct", proxyUrl: "", maxFileSizeBytes: 512 * 1024 * 1024, downloads: 2, requestsPerSecond: 2 }),
  });
  assert.equal(netSave.status, 200);

  const dlVerify = await admin.json("/api/admin/site-accounts/verify-download", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ source: "danbooru" }),
  });
  assert.equal(dlVerify.status, 200);
  assert.equal(dlVerify.body.galleryDl.available, false);
  assert.ok(dlVerify.body.galleryDl.advice, "缺少 gallery-dl 时应给出明确提示");
  const directDownloadSummary = dlVerify.body.directDownload;
  if (!directDownloadSummary.ok) {
    assert.equal(directDownloadSummary.errorCode, "network-timeout", `直连失败应归类为 network-timeout: ${JSON.stringify(directDownloadSummary)}`);
    assert.ok(!String(directDownloadSummary.error ?? "").includes("gallery-dl"), `直连错误不应提及 gallery-dl: ${directDownloadSummary.error}`);
    assert.ok(directDownloadSummary.elapsedMs < 9500, `直连探测应在 9.5s 内超时返回，实际 ${directDownloadSummary.elapsedMs}ms`);
  }

  // Switch to system proxy mode (still with stripped PATH and no HTTP_PROXY/HTTPS_PROXY env vars)
  const sysNetSave = await admin.json("/api/admin/network-settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ proxyMode: "system", proxyUrl: "", maxFileSizeBytes: 512 * 1024 * 1024, downloads: 2, requestsPerSecond: 2 }),
  });
  assert.equal(sysNetSave.status, 200);
  const sysDlVerify = await admin.json("/api/admin/site-accounts/verify-download", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ source: "danbooru" }),
  });
  assert.equal(sysDlVerify.status, 200);
  assert.equal(sysDlVerify.body.proxyMode, "system");
  const systemProxyDownloadSummary = {
    proxySource: sysDlVerify.body.proxySource,
    effectiveProxy: sysDlVerify.body.effectiveProxy,
    ...sysDlVerify.body.directDownload,
  };
  if (sysDlVerify.body.proxySource === "windows-system" && sysDlVerify.body.effectiveProxy) {
    assert.equal(sysDlVerify.body.directDownload.ok, true, `系统代理真实下载失败: ${JSON.stringify(sysDlVerify.body)}`);
    assert.equal(sysDlVerify.body.directDownload.status, 200);
    assert.ok(sysDlVerify.body.directDownload.bytes > 0);
    assert.ok(Boolean(sysDlVerify.body.directDownload.format));
    assert.ok(sysDlVerify.body.directDownload.width > 0 && sysDlVerify.body.directDownload.height > 0);
  }

  const acctSave = await admin.json("/api/admin/site-accounts/x", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ authToken: xAuthSecret, ct0: xCt0Secret }),
  });
  assert.equal(acctSave.status, 200, `site-accounts save failed: ${JSON.stringify(acctSave.body)}`);
  const encRaw = readFileSync(join(dataDir, "site-accounts.enc.json"), "utf8");
  assert.ok(!encRaw.includes(xAuthSecret) && !encRaw.includes(xCt0Secret), "密文文件中不应出现明文凭据");
  record(
    "p01-p02-network-and-accounts",
    `网络保存、缺失 gallery-dl 优雅提示、加密凭据 (${acctSave.body.storageProtection})、直连=${directDownloadSummary.ok ? `ok(${directDownloadSummary.bytes}B,${directDownloadSummary.elapsedMs}ms)` : `${directDownloadSummary.errorCode}(${directDownloadSummary.elapsedMs}ms)`}、系统代理(${systemProxyDownloadSummary.proxySource})=${systemProxyDownloadSummary.ok ? `ok(${systemProxyDownloadSummary.format},${systemProxyDownloadSummary.bytes}B,${systemProxyDownloadSummary.elapsedMs}ms)` : systemProxyDownloadSummary.errorCode}`,
  );

  // P03: rotate admin password
  const rotatePwd = await admin.json("/api/admin/access/admin-password", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ currentPassword: initialAdminPwd, newPassword: rotatedAdminPwd }),
  });
  assert.equal(rotatePwd.status, 200, `rotate admin pwd failed: ${JSON.stringify(rotatePwd.body)}`);
  const oldLogin = await new CookieClient(baseUrl).json("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: initialAdminPwd }),
  });
  assert.equal(oldLogin.status, 401);
  const newLogin = await admin.json("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: rotatedAdminPwd }),
  });
  assert.equal(newLogin.status, 200);

  // Guest permissions scoped to Folder A, original download blocked
  const guestCfg = await admin.json("/api/admin/access/guest", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({
      enabled: true,
      folderId: folderAId,
      allowOriginalDownload: false,
      expiresAt: null,
      password: { mode: "replace", value: guestPwd },
    }),
  });
  assert.equal(guestCfg.status, 200, `guest cfg failed: ${JSON.stringify(guestCfg.body)}`);
  const preview = await admin.json("/api/admin/access/guest-preview");
  assert.equal(preview.status, 200);
  assert.equal(preview.body.authorized, true);
  assert.equal(preview.body.allowOriginalDownload, false);

  const guest = new CookieClient(baseUrl);
  assert.equal((await guest.json("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: guestPwd }),
  })).status, 200);
  const guestItems = await guest.json("/api/items");
  assert.equal(guestItems.status, 200);
  assert.equal(guestItems.body.items.length, 1);
  assert.equal(guestItems.body.items[0].id, itemAId);
  assert.equal((await guest.req(`/api/items/${encodeURIComponent(itemBId)}`)).status, 403);
  assert.equal((await guest.req(`/media/${encodeURIComponent(itemAId)}/thumbnail`)).status, 200);
  assert.equal((await guest.req(`/media/${encodeURIComponent(itemAId)}/original`)).status, 403);
  assert.equal((await guest.req(`/media/${encodeURIComponent(itemAId)}/download`)).status, 403);

  // Password-protected share link
  const createdShare = await admin.json("/api/admin/shares", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ name: "RC3 分享测试", rootFolderId: folderAId, expiresAt: null, password: sharePwd, allowOriginalDownload: false }),
  });
  assert.equal(createdShare.status, 201);
  const shareId = createdShare.body.id;
  const shareToken = createdShare.body.token;
  const shareClient = new CookieClient(baseUrl);
  const shareInfo = await shareClient.json(`/api/share/${shareToken}`);
  assert.equal(shareInfo.status, 200);
  assert.equal(shareInfo.body.requiresPassword, true);
  assert.equal((await shareClient.json(`/api/share/${shareToken}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "wrong-password" }),
  })).status, 401);
  assert.equal((await shareClient.json(`/api/share/${shareToken}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: sharePwd }),
  })).status, 200);
  const shareItems = await shareClient.json("/api/items");
  assert.equal(shareItems.status, 200);
  assert.equal(shareItems.body.items.length, 1);
  assert.equal((await admin.json(`/api/admin/shares/${encodeURIComponent(shareId)}/revoke`, {
    method: "POST",
    headers: { "X-Raven-Admin": "1" },
  })).status, 200);
  assert.equal((await shareClient.json(`/api/share/${shareToken}`)).status, 410);
  record("p03-access-and-shares", "管理员轮换口令、访客目录隔离与原图拦截、访客预览、口令分享与撤销均通过");

  // P04: remote access config .env update preserving VIEWER_PASSWORD
  const remoteSave = await admin.json("/api/admin/remote-access", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ mode: "lan", port, restartNow: false }),
  });
  assert.equal(remoteSave.status, 200);
  const updatedEnv = readFileSync(envPath, "utf8");
  assert.ok(updatedEnv.includes("HOST=0.0.0.0"));
  assert.ok(updatedEnv.includes("ALLOW_LAN_HTTP=true"));
  assert.ok(updatedEnv.includes(`VIEWER_PASSWORD='${initialAdminPwd}'`));
  record("p04-remote-env", "远程访问切换局域网写入 .env 并保留原配置项");

  // P05: complete wizard
  const completedSetup = await admin.json("/api/admin/setup-center/state", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Raven-Admin": "1" },
    body: JSON.stringify({ goals: ["local", "remote", "sharing"], markCompleted: true }),
  });
  assert.equal(completedSetup.status, 200);
  assert.equal(completedSetup.body.shouldShowWizard, false);
  assert.ok(completedSetup.body.state.completedAt);

  // Restart bundled server and confirm persistence
  await stopServer(activeChild);
  activeChild = null;
  const run3 = startBundledServer({ nodeExe, serverEntry, appDir, testHome, dataDir, envPath, port, password: initialAdminPwd });
  activeChild = run3.child;
  await waitForHealth(baseUrl, run3.child);

  const afterAdmin = new CookieClient(baseUrl);
  assert.equal((await afterAdmin.json("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: rotatedAdminPwd }),
  })).status, 200);
  const afterSetup = await afterAdmin.json("/api/admin/setup-center");
  assert.equal(afterSetup.body.shouldShowWizard, false);
  assert.ok(afterSetup.body.state.completedAt);
  const afterAccounts = await afterAdmin.json("/api/admin/site-accounts");
  assert.equal(afterAccounts.body.sites.find((a) => a.site === "x")?.configured, true);
  const afterItems = await afterAdmin.json("/api/items");
  assert.equal(afterItems.body.items.length, 2);
  record("restart-persistence", "重启随包服务后轮换口令、向导完成状态、加密凭据与图库素材全部保留");

  await stopServer(activeChild);
  activeChild = null;

  // Silent uninstall
  execFileSync(join(dest, "unins000.exe"), ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], { windowsHide: true });
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(existsSync(join(dest, "Raven.exe")), false, "卸载后 Raven.exe 应被移除");
  assert.equal(readFileSync(join(appDataHome, ".env"), "utf8"), seedEnv);
  assert.equal(readFileSync(join(appDataHome, "data", "upgrade-marker.txt"), "utf8"), markerText);
  record("silent-uninstall", "静音卸载移除程序文件并完整保留用户数据");

  console.log("\n=== ACCEPTANCE SUMMARY ===");
  console.log(JSON.stringify({
    version,
    installerName,
    installerSize,
    sha256: actualSha,
    directDownload: directDownloadSummary,
    systemProxyDownload: systemProxyDownloadSummary,
    checks,
  }, null, 2));
} finally {
  if (activeChild) await stopServer(activeChild);
  if (createdAppDataHome && existsSync(appDataHome)) {
    rmSync(appDataHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  if (existsSync(workRoot)) {
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
