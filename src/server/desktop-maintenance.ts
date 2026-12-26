import type { FastifyInstance } from "fastify";
import { posix, win32, resolve } from "node:path";
import type { AccessRoutesDeps } from "./access-routes.js";
import { probeGalleryDlVersion } from "./creator-gallery.js";
import { inspectFormatTools, resolveFormatTool } from "./format-tools.js";
import { updateEnvKeys } from "./env-config.js";

const variables = { gallery: "RAVEN_GALLERY_DL", ffmpeg: "RAVEN_FFMPEG_PATH", "7zip": "RAVEN_7ZIP_PATH" };
const names = { gallery: ["gallery-dl"], ffmpeg: ["ffmpeg"], "7zip": ["7z", "7zz"] };

export function isToolPath(tool: keyof typeof names, path: string, platform = process.platform) {
  if (/['"\r\n\0]/.test(path)) return false;
  if (platform === "win32") {
    return /^[A-Za-z]:\\/.test(path) && names[tool].some(name => win32.basename(path).toLowerCase() === name + ".exe");
  }
  return posix.isAbsolute(path) && names[tool].includes(posix.basename(path));
}

async function inspect(env: NodeJS.ProcessEnv) {
  const gallery = env.RAVEN_GALLERY_DL?.trim();
  const [version, formats] = await Promise.all([
    probeGalleryDlVersion(gallery || "gallery-dl", true), inspectFormatTools(env, true),
  ]);
  return [
    { id: "gallery", version, path: gallery ?? "", available: !!version },
    ...formats.map(tool => ({
      id: tool.id, version: tool.version, available: tool.state === "available",
      path: tool.state === "available" ? resolveFormatTool(tool.id, env) : env[tool.variable] ?? "",
    })),
  ];
}

// Only the owning desktop process can send these messages. No HTTP equivalent.
export async function desktopMaintenance(message: Record<string, unknown>, deps: Pick<AccessRoutesDeps, "store" | "getFallbackEnv" | "authService">) {
  if (message.action === "reset" && typeof message.password === "string") {
    await deps.store.setAdminPassword(message.password, deps.getFallbackEnv());
    deps.authService.revokeByRole("admin");
    deps.authService.revokeByRole("guest");
    return { ok: true };
  }
  if (message.action === "inspect") return { tools: await inspect(process.env) };
  const { tool, path } = message;
  if (message.action !== "choose" || (tool !== "gallery" && tool !== "ffmpeg" && tool !== "7zip") ||
      typeof path !== "string" || !isToolPath(tool, path)) throw new Error("请选择本机磁盘上对应的程序文件");
  const key = variables[tool];
  const tools = await inspect({ ...process.env, [key]: path });
  if (!tools.some(t => t.id === tool && t.available)) throw new Error("程序未通过版本检测，已保留原配置");
  await updateEnvKeys({ [key]: path }, process.env.RAVEN_CONFIG_PATH ?? resolve(".env"));
  process.env[key] = path;
  return { tools };
}

export function registerDesktopMaintenance(app: FastifyInstance, deps: AccessRoutesDeps) {
  if (!process.send || process.env.RAVEN_DESKTOP_IPC !== "1") return;
  const receive = (msg: unknown) => {
    if (!msg || typeof msg !== "object" || !("type" in msg) || msg.type !== "maintenance" ||
        !("id" in msg) || typeof msg.id !== "string") return;
    const reply = (result: object) => {
      if (process.connected) process.send?.({ type: "maintenance-result", id: msg.id, result }, () => {});
    };
    void desktopMaintenance({ ...msg }, deps).then(reply, error => reply({
      error: error instanceof Error ? error.message : "操作失败，请重试",
    }));
  };
  process.on("message", receive);
  app.addHook("onClose", async () => { process.off("message", receive); });
}
