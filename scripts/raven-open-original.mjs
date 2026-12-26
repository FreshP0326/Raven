// @ts-check
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

export const BLOCKED_OPEN_EXTENSIONS = new Set([
  ".exe", ".com", ".bat", ".cmd", ".msi", ".msp", ".msu", ".scr", ".pif",
  ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".ps1", ".psm1", ".psd1", ".psc1",
  ".hta", ".cpl", ".msc", ".reg", ".inf", ".ins", ".isp",
  ".lnk", ".url", ".website", ".appref-ms", ".application", ".gadget", ".diagcab",
  ".jar", ".jnlp", ".dll", ".ocx", ".sys", ".drv", ".scf", ".shb", ".shs", ".settingcontent-ms",
  ".app", ".command", ".action", ".workflow", ".dmg", ".pkg",
  ".sh", ".bash", ".zsh", ".csh", ".ksh", ".run", ".desktop",
]);

/** @param {string} ext */
export function isBlockedOpenExtension(ext) {
  return BLOCKED_OPEN_EXTENSIONS.has(ext.toLowerCase());
}

/**
 * @param {string} rawName
 * @returns {{ filename: string; ext: string } | null}
 */
export function sanitizeOpenFilename(rawName) {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  const dot = trimmed.lastIndexOf(".");
  const trailing = dot >= 0 ? trimmed.slice(dot) : "";
  const hasExt = /^\.[a-zA-Z0-9_-]{1,16}$/.test(trailing);
  const rawStem = hasExt ? trimmed.slice(0, dot) : trimmed;
  const ext = hasExt ? trailing : "";
  let stem = rawStem
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (!stem || stem === "." || stem === "..") stem = "file";
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) stem = "_" + stem;
  stem = Array.from(stem).slice(0, 120).join("").replace(/[. ]+$/g, "") || "file";
  const filename = stem + ext;
  if (!filename || filename === "." || filename === ".." || /[<>:"/\\|?*\p{Cc}]|[. ]$/u.test(filename)) {
    return null;
  }
  return { filename, ext: ext.toLowerCase() };
}

/**
 * @param {string} root
 * @param {() => number} [now]
 */
async function expireOpened(root, now = Date.now) {
  const cutoff = now() - 24 * 60 * 60 * 1000;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^open-[a-zA-Z0-9_-]{6}$/.test(entry.name)) continue;
    const dir = join(root, entry.name);
    const info = await stat(dir).catch(() => null);
    if (info && info.mtimeMs < cutoff) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * @typedef {{
 *   status: number;
 *   headers: { get(name: string): string | null };
 *   body: (ReadableStream<Uint8Array> & { cancel?: () => Promise<void> }) | null;
 *   json?: () => Promise<unknown>;
 * }} OpenFetchResponse
 */

/**
 * @param {{
 *   fetch: (url: string, init: { credentials: "include"; redirect: "error"; cache: "no-store" }) => Promise<OpenFetchResponse>;
 *   userDataDir: string;
 *   openPath: (filePath: string) => Promise<string>;
 *   now?: () => number;
 * }} deps
 * @param {{ origin: string; id: string; deleted?: boolean }} options
 * @returns {Promise<{ ok: true } | { error: string }>}
 */
export async function openOriginalWith(deps, options) {
  const { origin, id, deleted = false } = options;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    return { error: "非法素材 ID" };
  }
  const url = new URL("/media/" + id + "/download" + (deleted ? "?deleted=1" : ""), origin).href;
  /** @type {OpenFetchResponse} */
  let response;
  try {
    response = await deps.fetch(url, {
      credentials: "include",
      redirect: "error",
      cache: "no-store",
    });
  } catch {
    return { error: "无法读取原文件，请检查素材库和下载权限" };
  }
  if (response.status !== 200 || !response.body) {
    let message = response.status === 401
      ? "登录状态已失效，请重新登录"
      : response.status === 403
        ? "此分享不允许打开原文件"
        : response.status === 404
          ? "原文件不存在或已移出素材库"
          : "无法读取原文件，请检查素材库和下载权限";
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json") && typeof response.json === "function") {
      try {
        const body = await response.json();
        if (body && typeof body === "object" && "error" in body && typeof body.error === "string" && body.error.trim()) {
          message = body.error.trim();
        }
      } catch {
        // Keep the status-derived fallback message.
      }
    } else if (response.body && typeof response.body.cancel === "function") {
      await response.body.cancel().catch(() => undefined);
    }
    return { error: message };
  }

  const encoded = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  let decoded = null;
  if (encoded) {
    try {
      decoded = decodeURIComponent(encoded);
    } catch {
      decoded = null;
    }
  }
  const sanitized = decoded ? sanitizeOpenFilename(decoded) : null;
  if (!sanitized) {
    if (typeof response.body.cancel === "function") {
      await response.body.cancel().catch(() => undefined);
    }
    return { error: "原文件名不适用于当前系统" };
  }
  if (isBlockedOpenExtension(sanitized.ext)) {
    if (typeof response.body.cancel === "function") {
      await response.body.cancel().catch(() => undefined);
    }
    return { error: "出于安全原因，不支持通过默认软件直接运行此类型文件" };
  }

  const root = join(deps.userDataDir, "open-external");
  let dir = "";
  let failure = "无法读取原文件，请检查素材库和下载权限";
  try {
    await mkdir(root, { recursive: true });
    await expireOpened(root, deps.now).catch(() => undefined);
    dir = await mkdtemp(join(root, "open-"));
    const file = join(dir, sanitized.filename);
    if (dirname(file) !== dir) {
      failure = "原文件名不适用于当前系统";
      throw new Error();
    }
    await pipeline(response.body, createWriteStream(file, { flags: "wx" }));
    failure = "无法使用默认软件打开此文件";
    const openError = await deps.openPath(file);
    if (openError) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return { error: "无法使用默认软件打开此文件：" + openError };
    }
    return { ok: true };
  } catch {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return { error: failure };
  }
}

/**
 * Resolve only server-authorized gallery IDs. Never expose a Vault object path
 * or pass the live library file to an external app that could mutate or lock it.
 * @param {Electron.Session} session
 * @param {string} origin
 * @param {string} id
 * @param {boolean} [deleted]
 */
export async function openOriginal(session, origin, id, deleted = false) {
  const { app, shell } = await import("electron");
  return openOriginalWith(
    {
      fetch: (url, init) => session.fetch(url, init),
      userDataDir: app.getPath("userData"),
      openPath: (filePath) => shell.openPath(filePath),
    },
    { origin, id, deleted },
  );
}
