import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

export function loadSettings() {
  const base = process.env.LOCALAPPDATA ?? "";
  const current = join(base, "Raven");
  const legacy = join(base, "Eagle Web");
  const home = !existsSync(join(current, ".env")) && existsSync(join(legacy, ".env")) ? legacy : current;
  const path = join(home, ".env");
  const settings = parseEnv(readFileSync(path, "utf8"));
  const accessPath = join(home, "data", "access-settings.json");
  const firstRunSetup = (settings.RAVEN_FIRST_RUN_SETUP ?? settings.EAGLE_FIRST_RUN_SETUP) === "true" && !settings.VIEWER_PASSWORD && !existsSync(accessPath);
  if (!settings.VIEWER_PASSWORD && !firstRunSetup) {
    const stored = JSON.parse(readFileSync(accessPath, "utf8"));
    if (!stored?.adminPasswordHash?.hash) throw new Error("无法读取管理员口令，请检查访问配置");
  }
  const key = join(home, "session.key");
  if (!existsSync(key)) writeFileSync(key, randomBytes(32).toString("hex"), { flag: "wx" });
  const secret = readFileSync(key, "utf8").trim();
  if (secret.length < 32) throw new Error("会话密钥损坏，请检查 " + key);
  Object.assign(process.env, {
    HOST: "127.0.0.1", PORT: "4178", PUBLIC_URL: "", GUEST_PASSWORD: "",
    EAGLE_LIBRARY_PATH: "", LIBRARY_SNAPSHOT_PATH: "", ALLOW_LAN_HTTP: "false", SECURE_COOKIES: "false",
    ...settings,
    ...(firstRunSetup ? { HOST: "127.0.0.1" } : {}),
    RAVEN_INSTALLED: "true",
    ADMIN_PASSWORD: settings.VIEWER_PASSWORD || randomBytes(32).toString("base64url"),
    RAVEN_FIRST_RUN_SETUP: String(firstRunSetup),
    SESSION_SECRET: secret,
    DATA_DIR: join(home, "data"),
    RAVEN_CONFIG_PATH: path,
    RAVEN_NODE_PATH: join(process.resourcesPath, "node.exe"),
  });
  return home;
}
