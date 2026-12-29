import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const RUN_KEY_PATH = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE_NAME = "Raven";
const MAC_LAUNCH_AGENT_LABEL = "com.raven.desktop";

export function getLinuxAutostartFile(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string {
  const configHome = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : path.join(homeDir, ".config");
  return path.join(configHome, "autostart", "raven.desktop");
}

function quoteDesktopExecArg(arg: string): string {
  const escaped = arg
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("`", "\\`")
    .replaceAll("$", "\\$")
    .replaceAll("%", "%%");
  if (/[\s"'\\><~|&;$*?()#`\t]/.test(arg)) {
    return `"${escaped}"`;
  }
  return escaped;
}

export function buildLinuxAutostartDesktopEntry(projectRoot: string, execArgs: readonly string[]): string {
  const execLine = execArgs.map(quoteDesktopExecArg).join(" ");
  const safeRoot = projectRoot.replaceAll(/[\r\n]/g, "");
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=Raven",
    "Comment=Raven local media library",
    `Exec=${execLine}`,
    `Path=${safeRoot}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

export function getMacOsAutostartFile(homeDir = homedir()): string {
  return path.join(homeDir, "Library", "LaunchAgents", `${MAC_LAUNCH_AGENT_LABEL}.plist`);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildMacOsLaunchAgentPlist(
  projectRoot: string,
  programArgs: readonly string[],
  envPath?: string,
): string {
  const argsXml = programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
  const envSection = envPath?.trim()
    ? [
        "  <key>EnvironmentVariables</key>",
        "  <dict>",
        "    <key>PATH</key>",
        `    <string>${escapeXml(envPath)}</string>`,
        "  </dict>",
      ].join("\n")
    : null;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${MAC_LAUNCH_AGENT_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argsXml,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(projectRoot)}</string>`,
    ...(envSection ? [envSection] : []),
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

async function resolveUnixAutostartArgs(projectRoot: string): Promise<string[] | null> {
  const packagedExec = process.env.RAVEN_AUTOSTART_EXEC?.trim();
  if (packagedExec) {
    try {
      await access(packagedExec);
      return [packagedExec];
    } catch {
      return null;
    }
  }
  const launcher = path.resolve(projectRoot, "scripts", "raven-desktop-launcher.mjs");
  try {
    await access(launcher);
    return [process.execPath, launcher];
  } catch {
    return null;
  }
}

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
  if (process.platform === "linux") {
    const args = await resolveUnixAutostartArgs(projectRoot);
    if (!args) return { supported: false, enabled: false };
    try {
      const content = await readFile(getLinuxAutostartFile(), "utf8");
      const disabled = /^\s*(?:Hidden=true|X-GNOME-Autostart-enabled=false)\s*$/im.test(content);
      const execMatch = /^\s*Exec=(.+)$/m.exec(content);
      const target = args[args.length - 1] ?? "";
      const matchesTarget = Boolean(execMatch && target && execMatch[1]!.includes(target));
      return { supported: true, enabled: !disabled && matchesTarget };
    } catch {
      return { supported: true, enabled: false };
    }
  }
  if (process.platform === "darwin") {
    const args = await resolveUnixAutostartArgs(projectRoot);
    if (!args) return { supported: false, enabled: false };
    try {
      const content = await readFile(getMacOsAutostartFile(), "utf8");
      const target = escapeXml(args[args.length - 1] ?? "");
      const enabled = content.includes(`<string>${MAC_LAUNCH_AGENT_LABEL}</string>`)
        && content.includes(target)
        && !/<key>Disabled<\/key>\s*<true\s*\/>/i.test(content);
      return { supported: true, enabled };
    } catch {
      return { supported: true, enabled: false };
    }
  }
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
  if (process.platform === "linux") {
    const args = await resolveUnixAutostartArgs(projectRoot);
    if (!args) throw new Error("未找到桌面启动入口 scripts/raven-desktop-launcher.mjs");
    const targetFile = getLinuxAutostartFile();
    if (enabled) {
      await mkdir(path.dirname(targetFile), { recursive: true });
      const tmp = `${targetFile}.${process.pid}.tmp`;
      const cwd = process.env.RAVEN_AUTOSTART_EXEC?.trim() ? path.dirname(args[0]!) : projectRoot;
      await writeFile(tmp, buildLinuxAutostartDesktopEntry(cwd, args), { encoding: "utf8", mode: 0o644 });
      await rename(tmp, targetFile);
      return { supported: true, enabled: true };
    }
    await rm(targetFile, { force: true });
    return { supported: true, enabled: false };
  }
  if (process.platform === "darwin") {
    const args = await resolveUnixAutostartArgs(projectRoot);
    if (!args) throw new Error("未找到桌面启动入口 scripts/raven-desktop-launcher.mjs");
    const targetFile = getMacOsAutostartFile();
    if (enabled) {
      await mkdir(path.dirname(targetFile), { recursive: true });
      const tmp = `${targetFile}.${process.pid}.tmp`;
      const cwd = process.env.RAVEN_AUTOSTART_EXEC?.trim() ? path.dirname(args[0]!) : projectRoot;
      await writeFile(tmp, buildMacOsLaunchAgentPlist(cwd, args, process.env.PATH), { encoding: "utf8", mode: 0o644 });
      await rename(tmp, targetFile);
      return { supported: true, enabled: true };
    }
    await rm(targetFile, { force: true });
    return { supported: true, enabled: false };
  }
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

export function registerAutostartRoutes(
  app: FastifyInstance,
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<boolean>,
) {
  app.get("/api/admin/autostart", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    return getAutostartStatus(resolveProjectRoot());
  });

  app.put<{ Body: { enabled?: unknown } }>("/api/admin/autostart", async (request, reply) => {
    if (!await requireAdmin(request, reply)) return;
    if (!isLocalAutostartRequest(request)) {
      return reply.code(403).send({ error: "开机自动启动仅允许在本机访问时修改" });
    }
    if (typeof request.body?.enabled !== "boolean") {
      return reply.code(400).send({ error: "enabled 必须是布尔值" });
    }
    try {
      return await setAutostartEnabled(resolveProjectRoot(), request.body.enabled);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "无法更新开机自动启动设置" });
    }
  });
}
