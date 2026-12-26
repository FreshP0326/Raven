import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const RUN_KEY_PATH = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE_NAME = "Raven";

export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
}

export interface LocalRequestLike {
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
}

export function resolveProjectRoot(): string {
  try {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  } catch {
    return process.cwd();
  }
}

export function isLocalAutostartRequest(request: LocalRequestLike): boolean {
  const ip = (request.ip ?? "").trim().toLowerCase();
  const isLoopback = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  if (!isLoopback) return false;

  if (request.headers["x-forwarded-for"] || request.headers["cf-connecting-ip"] || request.headers["cf-ray"]) {
    return false;
  }

  const rawHost = Array.isArray(request.headers.host) ? request.headers.host[0] : request.headers.host;
  if (!rawHost) return false;
  const host = rawHost.trim().toLowerCase();
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
}

export function buildWindowsAutostartCommand(projectRoot: string): string {
  const trayScript = path.resolve(projectRoot, "scripts", "raven-tray.ps1");
  return `powershell.exe -NoProfile -Sta -ExecutionPolicy Bypass -WindowStyle Hidden -File "${trayScript}"`;
}

async function queryRunRegistryValue(name = RUN_VALUE_NAME): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "reg.exe",
      ["query", RUN_KEY_PATH, "/v", name],
      { windowsHide: true },
    );
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      const match = line.match(/(?:Raven|EagleLanViewer)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i);
      if (match) return match[1].trim();
    }
    return stdout.trim() ? stdout.trim() : null;
  } catch {
    return null;
  }
}

async function legacyAutostart(projectRoot: string) {
  const legacy = await queryRunRegistryValue("EagleLanViewer");
  const script = path.resolve(projectRoot, "scripts", "eagle-viewer-tray.ps1");
  return legacy?.toLowerCase().includes(script.toLowerCase()) ?? false;
}

export async function getAutostartStatus(projectRoot: string): Promise<AutostartStatus> {
  if (process.platform !== "win32") {
    return { supported: false, enabled: false };
  }
  const trayScript = path.resolve(projectRoot, "scripts", "raven-tray.ps1");
  try {
    await access(trayScript);
  } catch {
    return { supported: false, enabled: false };
  }
  const current = await queryRunRegistryValue();
  if (!current) return { supported: true, enabled: await legacyAutostart(projectRoot) };
  const expected = buildWindowsAutostartCommand(projectRoot);
  const enabled = current.toLowerCase() === expected.toLowerCase()
    || current.toLowerCase().includes(trayScript.toLowerCase());
  return { supported: true, enabled };
}

export async function setAutostartEnabled(projectRoot: string, enabled: boolean): Promise<AutostartStatus> {
  if (process.platform !== "win32") {
    throw new Error("当前运行环境不支持开机自动启动");
  }
  const trayScript = path.resolve(projectRoot, "scripts", "raven-tray.ps1");
  try {
    await access(trayScript);
  } catch {
    throw new Error("未找到托盘启动脚本 scripts/raven-tray.ps1");
  }
  const legacy = await legacyAutostart(projectRoot);
  if (enabled) {
    const command = buildWindowsAutostartCommand(projectRoot);
    await execFileAsync(
      "reg.exe",
      ["add", RUN_KEY_PATH, "/v", RUN_VALUE_NAME, "/t", "REG_SZ", "/d", command, "/f"],
      { windowsHide: true },
    );
  }
  if (legacy) {
    await execFileAsync("reg.exe", ["delete", RUN_KEY_PATH, "/v", "EagleLanViewer", "/f"], { windowsHide: true });
  }
  if (enabled) return { supported: true, enabled: true };
  try {
    await execFileAsync(
      "reg.exe",
      ["delete", RUN_KEY_PATH, "/v", RUN_VALUE_NAME, "/f"],
      { windowsHide: true },
    );
  } catch (deleteError) {
    const remaining = await queryRunRegistryValue();
    if (remaining !== null) {
      throw new Error(deleteError instanceof Error ? `无法移除开机自启动项：${deleteError.message}` : "无法移除开机自启动项");
    }
  }
  return { supported: true, enabled: false };
}
