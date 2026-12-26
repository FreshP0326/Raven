// @ts-check
import { execFile as execFileCallback, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envFile = join(projectRoot, ".env");
if (existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // The server reports invalid configuration when it starts.
  }
}

const RELOADABLE_ENV_KEYS = new Set([
  "HOST",
  "PORT",
  "PUBLIC_URL",
  "ALLOW_LAN_HTTP",
  "SECURE_COOKIES",
  "EAGLE_LIBRARY_PATH",
  "LIBRARY_SNAPSHOT_PATH",
  "GUEST_PASSWORD",
  "GUEST_FOLDER_NAME",
]);

/** Reload runtime networking/library keys from an env file after an exit-75 restart. @param {string} [targetEnvFile] */
export async function reloadEnvFile(targetEnvFile = envFile) {
  if (!existsSync(targetEnvFile)) return;
  try {
    const raw = await readFile(targetEnvFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!RELOADABLE_ENV_KEYS.has(key)) continue;
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
      ) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
  } catch {
    // Keep current environment if transient read fails.
  }
}

/** @typedef {"cli" | "desktop"} EntryOwner */
/** @typedef {{ version: 1, owner: EntryOwner, pid: number, detached: boolean, startedAt: number }} ServiceOwner */
/** @typedef {{ root: string, dataDir: string, port: number, host: string, localUrl: string, publicUrl: string | null, serverPath: string, ownerPath: string, lockPath: string, stopPath: string }} ServiceConfig */

/** @returns {ServiceConfig} */
export function getServiceConfig() {
  const port = Number(process.env.PORT ?? 4177);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT 必须是 1 到 65535 之间的整数");
  const configuredDataDir = process.env.DATA_DIR ?? "data";
  const dataDir = isAbsolute(configuredDataDir) ? configuredDataDir : resolve(projectRoot, configuredDataDir);
  return {
    root: projectRoot,
    dataDir,
    port,
    host: process.env.HOST ?? "127.0.0.1",
    localUrl: `http://127.0.0.1:${port}`,
    publicUrl: process.env.PUBLIC_URL?.trim().replace(/\/$/, "") || null,
    serverPath: join(projectRoot, "dist-server", "index.js"),
    ownerPath: join(dataDir, "entry-service.json"),
    lockPath: join(dataDir, "entry-service.lock"),
    stopPath: join(dataDir, "entry-service-stop.json"),
  };
}

/** @param {unknown} payload */
function isRavenHealth(payload) {
  if (!payload || typeof payload !== "object") return false;
  const health = /** @type {Record<string, unknown>} */ (payload);
  return health.ok === true
    && health.authenticated === false
    && typeof health.eagleConnected === "boolean"
    && Boolean(health.index && typeof health.index === "object");
}

/** @param {ServiceConfig} config @param {number} timeoutMs */
export async function readHealth(config = getServiceConfig(), timeoutMs = 900) {
  try {
    const response = await fetch(`${config.localUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const payload = /** @type {unknown} */ (await response.json());
    return isRavenHealth(payload) ? payload : null;
  } catch {
    return null;
  }
}

/** @param {number} pid */
export function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

/** @type {Map<string, number>} */
const verifiedViewerPids = new Map();
const VIEWER_PID_CACHE_TTL_MS = 2_000;

/** @param {number} pid */
function clearViewerPidCache(pid) {
  const prefix = `${pid}\0`;
  for (const key of verifiedViewerPids.keys()) {
    if (key.startsWith(prefix)) verifiedViewerPids.delete(key);
  }
}

/** @param {number} pid @param {ServiceConfig} config */
export async function isViewerProcess(pid, config = getServiceConfig()) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !isProcessRunning(pid)) {
    clearViewerPidCache(pid);
    return false;
  }
  const normalizedServer = config.serverPath.replaceAll("\\", "/").toLowerCase();
  const cacheKey = `${pid}\0${normalizedServer}`;
  const cachedUntil = verifiedViewerPids.get(cacheKey);
  if (cachedUntil !== undefined && Date.now() < cachedUntil) {
    return true;
  }
  try {
    let commandLine;
    if (process.platform === "win32") {
      const shell = existsSync("C:\\Program Files\\PowerShell\\7\\pwsh.exe") ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : "powershell.exe";
      ({ stdout: commandLine } = await execFile(shell, [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); (Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`,
      ], { windowsHide: true }));
    } else if (process.platform === "linux") {
      commandLine = (await readFile(`/proc/${pid}/cmdline`)).toString("utf8").replaceAll("\0", " ");
    } else {
      ({ stdout: commandLine } = await execFile("ps", ["-ww", "-p", String(pid), "-o", "command="]));
    }
    const normalizedCommand = commandLine.replaceAll("\\", "/").toLowerCase();
    const matched = normalizedCommand.includes(normalizedServer);
    if (matched) verifiedViewerPids.set(cacheKey, Date.now() + VIEWER_PID_CACHE_TTL_MS);
    else verifiedViewerPids.delete(cacheKey);
    return matched;
  } catch {
    verifiedViewerPids.delete(cacheKey);
    return false;
  }
}

/** @param {ServiceConfig} config */
export async function readServiceOwner(config = getServiceConfig()) {
  try {
    const parsed = /** @type {unknown} */ (JSON.parse(await readFile(config.ownerPath, "utf8")));
    if (!parsed || typeof parsed !== "object") return null;
    const value = /** @type {Record<string, unknown>} */ (parsed);
    if (value.version !== 1 || (value.owner !== "cli" && value.owner !== "desktop") || !Number.isSafeInteger(value.pid) || Number(value.pid) <= 0 || typeof value.detached !== "boolean" || !Number.isSafeInteger(value.startedAt)) return null;
    const owner = /** @type {ServiceOwner} */ (value);
    if (!await isViewerProcess(owner.pid, config)) {
      await rm(config.ownerPath, { force: true });
      return null;
    }
    return owner;
  } catch {
    return null;
  }
}

/** @param {ServiceConfig} config @param {ServiceOwner} owner */
async function writeServiceOwner(config, owner) {
  const temporaryPath = `${config.ownerPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(owner)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporaryPath, config.ownerPath);
}

/** @param {ServiceConfig} config */
async function removeServiceOwner(config) {
  await rm(config.ownerPath, { force: true });
}

/** @param {ServiceConfig} config */
async function waitForStartLock(config) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const lock = JSON.parse(await readFile(config.lockPath, "utf8"));
      if (await readHealth(config)) return false;
      const lockAge = Date.now() - Number(lock.startedAt);
      if (!isProcessRunning(Number(lock.pid)) || lockAge > 120_000) await rm(config.lockPath, { force: true });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return true;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 350));
  }
  throw new Error("服务仍在启动，请稍后重试");
}

/** @param {import("node:child_process").ChildProcess} child @param {ServiceConfig} config */
async function waitForHealthyService(child, config) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    if (await readHealth(config, 120)) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return false;
}

/** @param {object} options @param {EntryOwner} options.owner @param {boolean} options.detached @param {string} options.nodePath @param {ServiceConfig} [options.config] */
export async function startService({ owner, detached, nodePath, config = getServiceConfig() }) {
  // Probe once under the start lock so two launchers cannot both decide to spawn.
  if (!existsSync(config.serverPath)) {
    if (await readHealth(config)) return { startedByUs: false, owner: await readServiceOwner(config), child: null, config };
    throw new Error("尚未构建服务，请先运行 pnpm build");
  }
  await mkdir(config.dataDir, { recursive: true });
  const lock = await waitForStartLock(config);
  if (!lock) return { startedByUs: false, owner: await readServiceOwner(config), child: null, config };

  let lockHandle;
  try {
    lockHandle = await open(config.lockPath, "wx", 0o600);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST") throw error;
    const anotherStart = await waitForStartLock(config);
    if (!anotherStart) return { startedByUs: false, owner: await readServiceOwner(config), child: null, config };
    lockHandle = await open(config.lockPath, "wx", 0o600);
  }

  let child;
  try {
    await lockHandle.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`, "utf8");
    if (await readHealth(config, 120)) return { startedByUs: false, owner: await readServiceOwner(config), child: null, config };
    await rm(config.stopPath, { force: true });
    const stdout = detached ? await open(join(config.dataDir, "server.stdout.log"), "a", 0o600) : null;
    let stderr;
    try {
      stderr = detached ? await open(join(config.dataDir, "server.stderr.log"), "a", 0o600) : null;
      await stdout?.writeFile(`
[${new Date().toISOString()}] Starting Raven (${owner}, port ${config.port})
`);
      child = spawn(nodePath, [config.serverPath], {
        cwd: config.root,
        env: detached ? { ...process.env, RAVEN_DESKTOP_IPC: owner === "desktop" ? "1" : "0", NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? join(config.dataDir, "node-compile-cache"), LOG_LEVEL: process.env.LOG_LEVEL ?? "warn" } : process.env,
        detached: detached && process.platform !== "win32",
        stdio: stdout && stderr ? (owner === "desktop" ? ["ignore", stdout.fd, stderr.fd, "ipc"] : ["ignore", stdout.fd, stderr.fd]) : "inherit",
        windowsHide: true,
      });
    } finally {
      await Promise.all([stdout?.close(), stderr?.close()]);
    }
    if (!child.pid) throw new Error("无法启动服务进程");
    const entry = /** @type {ServiceOwner} */ ({ version: 1, owner, pid: child.pid, detached, startedAt: Date.now() });
    await writeServiceOwner(config, entry);
    const spawnedChild = child;
    let spawnError = null;
    spawnedChild.once("error", (error) => { spawnError = error; });
    if (detached) spawnedChild.unref();
    const ready = await waitForHealthyService(spawnedChild, config);
    if (!ready) {
      if (await readHealth(config)) {
        await removeServiceOwner(config);
        return { startedByUs: false, owner: null, child: null, config };
      }
      await removeServiceOwner(config);
      if (spawnError) throw spawnError;
      if (spawnedChild.exitCode !== null || spawnedChild.signalCode !== null) {
        throw new Error(`服务启动时退出（${spawnedChild.exitCode ?? spawnedChild.signalCode}），请检查 data/server.stderr.log`);
      }
      throw new Error("服务未能在 90 秒内启动，请检查 dist-server 和 data/server.stderr.log");
    }
    return { startedByUs: true, owner: entry, child: spawnedChild, config };
  } catch (error) {
    if (child?.pid && await isViewerProcess(child.pid, config)) await stopProcessTree(child.pid, detached);
    const owner = await readServiceOwner(config);
    if (owner?.pid === child?.pid) await removeServiceOwner(config);
    throw error;
  } finally {
    await lockHandle.close();
    await rm(config.lockPath, { force: true });
  }
}

/** @param {number} pid @param {boolean} detached */
async function stopProcessTree(pid, detached) {
  clearViewerPidCache(pid);
  if (!isProcessRunning(pid)) return;
  let gracefulRequested = true;
  if (process.platform === "win32") {
    try {
      await execFile("taskkill.exe", ["/PID", String(pid), "/T"], { windowsHide: true });
    } catch {
      // Headless node.exe has no window; taskkill /T fails immediately and requires /F.
      gracefulRequested = false;
    }
  } else {
    try {
      process.kill(detached ? -pid : pid, "SIGTERM");
    } catch {
      return;
    }
  }
  if (gracefulRequested) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && isProcessRunning(pid)) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
  }
  if (isProcessRunning(pid) && process.platform === "win32") {
    try {
      await execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    } catch {
      // The process may have exited between the check and taskkill.
    }
  } else if (isProcessRunning(pid)) {
    try {
      process.kill(detached ? -pid : pid, "SIGKILL");
    } catch {
      // The process may have exited between the check and kill.
    }
  }
  const forceDeadline = Date.now() + 2_000;
  while (Date.now() < forceDeadline && isProcessRunning(pid)) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  clearViewerPidCache(pid);
}

/** Stop only the service recorded by the requested entry. @param {EntryOwner} requestedOwner @param {ServiceConfig} [config] */
export async function stopOwnedService(requestedOwner, config = getServiceConfig()) {
  const owner = await readServiceOwner(config);
  if (!owner || owner.owner !== requestedOwner) return false;
  if (owner.owner === "cli" && !owner.detached) {
    const temporaryPath = `${config.stopPath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify({ pid: owner.pid })}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, config.stopPath);
  }
  await stopProcessTree(owner.pid, owner.detached);
  if (!isProcessRunning(owner.pid)) {
    clearViewerPidCache(owner.pid);
    try {
      const parsed = /** @type {{ pid?: unknown }} */ (JSON.parse(await readFile(config.ownerPath, "utf8")));
      if (parsed?.pid === owner.pid) await removeServiceOwner(config);
    } catch {
      // Owner file was already removed.
    }
    return true;
  }
  await rm(config.stopPath, { force: true });
  throw new Error("服务进程仍在运行，未清除其归属记录");
}

/** @param {ServiceConfig} config @param {number} pid */
export async function consumeStopRequest(config, pid) {
  try {
    const request = JSON.parse(await readFile(config.stopPath, "utf8"));
    await rm(config.stopPath, { force: true });
    return Number(request.pid) === pid;
  } catch {
    return false;
  }
}

/** @param {ServiceConfig} [config] */
export async function getServiceStatus(config = getServiceConfig()) {
  const health = await readHealth(config);
  const owner = health ? await readServiceOwner(config) : null;
  return { running: Boolean(health), owner, config };
}

/** @param {ServiceConfig} [config] */
export function getAccessUrls(config = getServiceConfig()) {
  const urls = [config.localUrl];
  if (config.publicUrl) urls.push(config.publicUrl);
  if (config.host === "0.0.0.0" || config.host === "::") {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === "IPv4" && !entry.internal) urls.push(`http://${entry.address}:${config.port}`);
      }
    }
  }
  return [...new Set(urls)];
}

/** @param {import("node:child_process").ChildProcess} child */
export function waitForServiceProcess(child) {
  return new Promise((resolvePromise) => child.once("exit", (code, signal) => resolvePromise({ code, signal })));
}
