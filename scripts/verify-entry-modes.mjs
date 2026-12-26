#!/usr/bin/env node
// @ts-check
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { getServiceConfig, getServiceStatus, readHealth, startService, stopOwnedService } from "./raven-service.mjs";

const envNames = [
  "APPDATA", "ADMIN_PASSWORD", "DATA_DIR", "EAGLE_API_URL", "EAGLE_LIBRARY_PATH", "GUEST_PASSWORD",
  "HOST", "LIBRARY_SNAPSHOT_PATH", "PORT", "PUBLIC_URL",
  "SECURE_COOKIES", "SESSION_SECRET",
];

async function reservePort() {
  const server = createServer();
  /** @type {Promise<void>} */
  const listening = new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1" }, () => resolvePromise());
  });
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法取得临时测试端口");
  /** @type {Promise<void>} */
  const closing = new Promise((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
  await closing;
  return address.port;
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), "raven-entry-verify-"));
  const previousEnv = new Map(envNames.map((name) => [name, process.env[name]]));
  let cliService;
  let desktopOwnedService;
  try {
    const dataDir = join(root, "data");
    const libraryPath = join(root, "empty.library");
    await mkdir(join(libraryPath, "images"), { recursive: true });
    await writeFile(join(libraryPath, "metadata.json"), '{"folders":[]}');
    await writeFile(join(libraryPath, "mtime.json"), '{"all":1}');
    const port = await reservePort();
    Object.assign(process.env, {
      APPDATA: root,
      ADMIN_PASSWORD: "verify-admin-password-47",
      DATA_DIR: dataDir,
      EAGLE_API_URL: "http://127.0.0.1:1",
      EAGLE_LIBRARY_PATH: libraryPath,
      GUEST_PASSWORD: "verify-guest-password-48",
      HOST: "127.0.0.1",
      LIBRARY_SNAPSHOT_PATH: join(dataDir, "library-snapshot.json"),
      PORT: String(port),
      PUBLIC_URL: "",
      SECURE_COOKIES: "false",
      SESSION_SECRET: "verify-session-secret-012345678901234567890123",
    });

    const config = getServiceConfig();
    cliService = await startService({ owner: "cli", detached: true, nodePath: process.execPath, config });
    assert.equal(cliService.startedByUs, true, "CLI should launch the isolated test service");
    assert.ok(await readHealth(config), "the isolated test service should answer its health endpoint");

    const desktopService = await startService({ owner: "desktop", detached: true, nodePath: process.execPath, config });
    assert.equal(desktopService.startedByUs, false, "Desktop should reuse a healthy existing service");
    assert.equal(desktopService.owner?.owner, "cli", "the original CLI owner should be preserved");
    assert.equal(await stopOwnedService("desktop", config), false, "Desktop must not stop a CLI-owned service");
    assert.equal((await getServiceStatus(config)).running, true, "the service should remain available");

    assert.equal(await stopOwnedService("cli", config), true, "CLI should stop its own service");
    assert.equal(await readHealth(config), null, "the service should stop responding");

    desktopOwnedService = await startService({ owner: "desktop", detached: true, nodePath: process.execPath, config });
    assert.equal(desktopOwnedService.startedByUs, true, "Desktop should launch a service when none is running");
    assert.equal(desktopOwnedService.owner?.owner, "desktop", "the desktop owner should be recorded");
    assert.equal(await stopOwnedService("cli", config), false, "CLI must not stop a desktop-owned service");
    assert.equal((await getServiceStatus(config)).running, true, "the desktop-owned service should remain available");
    assert.equal(await stopOwnedService("desktop", config), true, "Desktop should stop its own service");
    assert.equal(await readHealth(config), null, "the desktop-owned service should stop responding");
    console.log("CLI and Desktop launch, reuse, owner boundaries, and owner-specific stop passed in a temporary data directory.");
  } finally {
    if (cliService?.startedByUs) await stopOwnedService("cli", cliService.config).catch(() => false);
    if (desktopOwnedService?.startedByUs) await stopOwnedService("desktop", desktopOwnedService.config).catch(() => false);
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    // An owner check can fail before normal shutdown. Only reap our own child handles.
    for (const service of [cliService, desktopOwnedService]) {
      const child = service?.child;
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
    }
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
