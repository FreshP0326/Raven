import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveEffectiveProxy } from "./network-settings.js";
import { isSiteAccountKey, type SiteAccountKey } from "./site-accounts.js";

const execute = promisify(execFile);
export const galleryPython = process.env.RAVEN_PYTHON || (process.platform === "win32" ? "python" : "python3");
export const localArgs = ["-B", "-P", "-X", "utf8", resolve("scripts/gallery_local.py")];

function marker(dir: string, site: SiteAccountKey) {
  return join(dir, site + "-gallery-dl.disabled");
}

export function disconnected(dir: string, site: SiteAccountKey) {
  return existsSync(marker(dir, site));
}

export async function setDisconnected(dir: string, site: SiteAccountKey, disabled: boolean) {
  if (disabled) await writeFile(marker(dir, site), "1\n", { mode: 0o600 });
  else await rm(marker(dir, site), { force: true });
}

// The helper reports only site names or a verification outcome.
async function inspect(dir: string, site?: SiteAccountKey) {
  const proxy = site ? (await resolveEffectiveProxy(dir)).proxyUrl : null;
  const task = execute(galleryPython, [...localArgs, ...(site ? ["verify", site] : ["list"])],
    { windowsHide: true, timeout: 30000, maxBuffer: 65536, encoding: "utf8" });
  task.child.stdin?.on("error", () => {}).end(JSON.stringify({ proxy }));
  try {
    return (await task).stdout.trim();
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null;
    if (code === 20) throw new Error("未检测到本站的 gallery-dl 配置");
    if (code === 21) throw new Error("站点拒绝授权，请检查本机 gallery-dl 配置");
    if (code === 22) throw new Error("未返回可验证的账号内容，请稍后重试");
    if (code === 23) throw new Error("站点限流（HTTP 429），请稍后重试");
    if (code === 24 || code === null) throw new Error("验证超时或网络异常，请稍后重试");
    throw new Error("无法读取本机配置，请检查 Python 与 gallery-dl 安装");
  }
}

export async function configuredGallerySites(dir: string) {
  const result: unknown = JSON.parse(await inspect(dir));
  if (!Array.isArray(result)) throw new Error("本机配置检测失败");
  return result.filter(isSiteAccountKey);
}

export async function checkLocalGallery(dir: string, site: SiteAccountKey) {
  const result = await inspect(dir, site);
  if (result !== "verified" && result !== "configured") throw new Error("无法确认授权状态");
  return result === "verified";
}
