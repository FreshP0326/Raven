import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { formatPlugins, type FormatTool } from "./media-types.js";

const tools = {
  ffmpeg: {
    name: "FFmpeg", commands: ["ffmpeg"], variable: "RAVEN_FFMPEG_PATH",
    download: "https://ffmpeg.org/download.html", probe: ["-version"], signature: /ffmpeg version/i,
  },
  "7zip": {
    name: "7-Zip", commands: ["7zz", "7z"], variable: "RAVEN_7ZIP_PATH",
    download: "https://www.7-zip.org/download.html", probe: ["i"], signature: /7-Zip|NanaZip|p7zip/i,
  },
} satisfies Record<FormatTool, { name: string; commands: string[]; variable: string; download: string; probe: string[]; signature: RegExp }>;

export function isFormatTool(id: unknown): id is FormatTool {
  return typeof id === "string" && Object.hasOwn(tools, id);
}

export class MissingFormatTool extends Error {
  constructor(readonly tool: FormatTool) {
    const spec = tools[tool];
    super(`未找到可用的 ${spec.name}。请在服务器安装并加入 PATH，或设置 ${spec.variable} 后重启。下载地址 ${spec.download}`);
  }
}

// Only the server environment controls executables. Never search relative to an asset or shell.
export function resolveFormatTool(id: FormatTool, env: NodeJS.ProcessEnv = process.env): string {
  const spec = tools[id];
  const override = env[spec.variable]?.trim();
  const candidates = override ? [override] : (env.PATH ?? "").split(delimiter)
    .map((dir) => dir.replace(/^"|"$/g, "")).filter(isAbsolute)
    .flatMap((dir) => spec.commands.map((cmd) => join(dir, process.platform === "win32" ? cmd + ".exe" : cmd)));
  for (const executable of candidates) {
    if (!isAbsolute(executable)) continue;
    try {
      accessSync(executable, constants.X_OK);
      return executable;
    } catch { /* Try the next PATH entry. */ }
  }
  throw new MissingFormatTool(id);
}

const FORMAT_TOOLS_CACHE_TTL_MS = 60_000;
type FormatToolInspection = Array<{
  id: FormatTool;
  name: string;
  variable: string;
  download: string;
  formats: Array<{ plugin: string; extensions: readonly string[]; conditional: boolean }>;
  state: "available" | "missing" | "unusable";
  version?: string;
}>;
const formatToolsCache = new Map<string, { expiresAt: number; value: FormatToolInspection }>();
const formatToolsInFlight = new Map<string, Promise<FormatToolInspection>>();

export async function inspectFormatTools(env: NodeJS.ProcessEnv = process.env, refresh = false): Promise<FormatToolInspection> {
  const cacheKey = `${env.PATH ?? ""}\0${env.RAVEN_FFMPEG_PATH ?? ""}\0${env.RAVEN_7ZIP_PATH ?? ""}`;
  const cached = formatToolsCache.get(cacheKey);
  if (!refresh && cached && cached.expiresAt > Date.now()) return cached.value;
  const inflight = formatToolsInFlight.get(cacheKey);
  if (inflight) return inflight;

  const probePromise = Promise.all(Object.keys(tools).filter(isFormatTool).map(async (id) => {
    const { name, variable, download, probe, signature } = tools[id];
    const groups = formatPlugins.filter((plugin) => plugin.tool === id || plugin.conditionalTool === id);
    const formats = groups.map(({ id: plugin, extensions, conditionalTool }) => ({
      plugin, extensions, conditional: conditionalTool === id,
    }));
    const info = { id, name, variable, download, formats };
    try {
      const executable = resolveFormatTool(id, env);
      const { stdout } = await promisify(execFile)(executable, probe, { windowsHide: true, timeout: 5000, maxBuffer: 512 * 1024 });
      const version = stdout.split(/\r?\n/).find((line) => signature.test(line))?.trim().slice(0, 160);
      if (version) return { ...info, state: "available" as const, version };
    } catch (error) {
      if (error instanceof MissingFormatTool) return { ...info, state: "missing" as const };
    }
    return { ...info, state: "unusable" as const };
  })).then((value) => {
    formatToolsCache.set(cacheKey, { expiresAt: Date.now() + FORMAT_TOOLS_CACHE_TTL_MS, value });
    return value;
  }).finally(() => {
    formatToolsInFlight.delete(cacheKey);
  });

  formatToolsInFlight.set(cacheKey, probePromise);
  return probePromise;
}
