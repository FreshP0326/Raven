// @ts-check
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";

/**
 * Resolve the per-user configuration directory on macOS and Linux.
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [homeDir]
 */
export function resolveUnixConfigHome(
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
) {
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "Raven");
  }
  const xdg = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : join(homeDir, ".config");
  return join(xdg, "Raven");
}

export function loadSettings() {
  const home = resolveUnixConfigHome();
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const envPath = join(home, ".env");
  if (!existsSync(envPath)) {
    writeFileSync(
      envPath,
      "RAVEN_FIRST_RUN_SETUP=true\nHOST=127.0.0.1\nPORT=4178\n",
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
  }
  const settings = parseEnv(readFileSync(envPath, "utf8"));
  const accessPath = join(dataDir, "access-settings.json");
  const firstRunSetup =
    (settings.RAVEN_FIRST_RUN_SETUP ?? settings.EAGLE_FIRST_RUN_SETUP) === "true" &&
    !settings.VIEWER_PASSWORD &&
    !existsSync(accessPath);
  if (!settings.VIEWER_PASSWORD && !firstRunSetup) {
    const stored = JSON.parse(readFileSync(accessPath, "utf8"));
    if (!stored?.adminPasswordHash?.hash) {
      throw new Error("无法读取管理员口令，请检查访问配置");
    }
  }
  const keyPath = join(home, "session.key");
  if (!existsSync(keyPath)) {
    writeFileSync(keyPath, randomBytes(32).toString("hex"), { encoding: "utf8", mode: 0o600, flag: "wx" });
  }
  const secret = readFileSync(keyPath, "utf8").trim();
  if (secret.length < 32) throw new Error("会话密钥损坏，请检查 " + keyPath);
  const bundledNode = join(process.resourcesPath, "node");
  Object.assign(process.env, {
    HOST: "127.0.0.1",
    PORT: "4178",
    PUBLIC_URL: "",
    GUEST_PASSWORD: "",
    EAGLE_LIBRARY_PATH: "",
    LIBRARY_SNAPSHOT_PATH: "",
    ALLOW_LAN_HTTP: "false",
    SECURE_COOKIES: "false",
    ...settings,
    ...(firstRunSetup ? { HOST: "127.0.0.1" } : {}),
    RAVEN_INSTALLED: "true",
    ADMIN_PASSWORD: settings.VIEWER_PASSWORD || randomBytes(32).toString("base64url"),
    RAVEN_FIRST_RUN_SETUP: String(firstRunSetup),
    SESSION_SECRET: secret,
    DATA_DIR: dataDir,
    RAVEN_CONFIG_PATH: envPath,
    RAVEN_NODE_PATH: existsSync(bundledNode) ? bundledNode : process.env.RAVEN_NODE_PATH || "node",
    RAVEN_AUTOSTART_EXEC: process.env.RAVEN_AUTOSTART_EXEC || process.execPath,
  });
  return home;
}
