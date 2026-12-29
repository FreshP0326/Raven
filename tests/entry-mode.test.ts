import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAccessUrls, isViewerProcess, readHealth } from "../scripts/raven-service.mjs";

afterEach(() => vi.unstubAllGlobals());

const healthConfig = {
  localUrl: "http://127.0.0.1:4177",
  root: "C:/raven",
  dataDir: "C:/raven/data",
  port: 4177,
  host: "127.0.0.1",
  publicUrl: null,
  serverPath: "C:/raven/dist-server/index.js",
  ownerPath: "C:/raven/data/entry-service.json",
  lockPath: "C:/raven/data/entry-service.lock",
  stopPath: "C:/raven/data/entry-service-stop.json",
};

describe("entry mode service discovery", () => {
  it("recognizes Raven with Eagle online or offline and rejects incomplete health responses", async () => {
    const health = { ok: true, authenticated: false, eagleConnected: false, index: { phase: "idle" } };
    const probe = (payload: unknown) => {
      vi.stubGlobal("fetch", async () => Response.json(payload));
      return readHealth(healthConfig);
    };
    await expect(probe(health)).resolves.toEqual(health);
    const connected = { ...health, eagleConnected: true, index: { phase: "ready" } };
    await expect(probe(connected)).resolves.toEqual(connected);
    for (const field of Object.keys(health)) {
      await expect(probe({ ...health, [field]: undefined }), field).resolves.toBeNull();
    }
  });

  it("lists loopback, public, and LAN addresses without duplicates", () => {
    const config = {
      localUrl: "http://127.0.0.1:4177",
      publicUrl: "https://gallery.example",
      host: "0.0.0.0",
      port: 4177,
    };
    const urls = getAccessUrls(config);
    expect(urls.slice(0, 2)).toEqual([config.localUrl, config.publicUrl]);
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.every((url) => url.startsWith("http://") || url.startsWith("https://"))).toBe(true);
  });

  it("checks whether a running PID matches the configured server path", async () => {
    const marker = `/tmp/raven-entry-check-${Date.now()}/dist-server/index.js`;
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", marker], { stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      if (!child.pid) throw new Error("Child PID unavailable");
      const [other, matching] = await Promise.all([
        isViewerProcess(child.pid, { ...healthConfig, serverPath: "definitely-not-this-process/dist-server/index.js" }),
        isViewerProcess(child.pid, { ...healthConfig, serverPath: marker }),
      ]);
      expect(other).toBe(false);
      expect(matching).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGKILL");
        await exited;
      }
    }
  }, 10_000);
});
