// @ts-check
import { app, clipboard, ClipboardItem } from "electron";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { pipeline } from "node:stream/promises";

/** @param {string} root */
async function expireCopies(root) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^copy-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const dir = join(root, entry.name);
    if ((await stat(dir)).mtimeMs < cutoff) await rm(dir, { recursive: true, force: true });
  }
}

/** @param {string} path */
async function imagePixels(path) {
  // Use the original's first frame, including EXIF orientation. Never resize it.
  const { default: sharp } = await import("sharp");
  const data = await sharp(path, { limitInputPixels: 100_000_000 }).rotate().png().toBuffer();
  return new globalThis.Blob([new Uint8Array(data)], { type: "image/png" });
}

/**
 * Resolve only server-authorized gallery IDs. Never expose a Vault object path
 * or put the live library file on the clipboard where another app can move it.
 * @param {Pick<Electron.Session, "fetch">} session
 * @param {string} origin
 * @param {string[]} ids
 * @param {boolean} image
 * @param {boolean} [asJpg]
 */
export async function copyOriginals(session, origin, ids, image, asJpg = false) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 ||
      !ids.every(id => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id))) {
    return { error: "请选择 1 至 500 个素材" };
  }
  const root = join(app.getPath("userData"), "clipboard");
  await mkdir(root, { recursive: true });
  await expireCopies(root).catch(() => undefined);
  const dir = await mkdtemp(join(root, "copy-"));
  const files = [];
  let jpgCount = 0;
  let failure = "无法读取原文件，请检查素材库和下载权限";
  try {
    for (const id of new Set(ids)) {
      const response = await session.fetch(new URL("/media/" + id + "/download", origin).href, {
        credentials: "include", redirect: "error", cache: "no-store",
      });
      const encoded = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      if (response.status !== 200 || !response.body || !encoded) throw new Error();
      const name = decodeURIComponent(encoded);
      if (!name || /[<>:"/\\|?*\p{Cc}]|[. ]$/u.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) {
        failure = "原文件名不适用于当前系统";
        throw new Error();
      }
      const folder = join(dir, String(files.length));
      await mkdir(folder);
      const mime = response.headers.get("content-type")?.split(";")[0].toLowerCase();
      const jpg = asJpg && mime?.startsWith("image/");
      const file = join(folder, jpg ? parse(name).name + ".jpg" : name);
      if (jpg && mime !== "image/jpeg") {
        failure = "无法将 " + name + " 转为 JPG，请使用「复制原文件」";
        const { default: sharp } = await import("sharp");
        const encoder = sharp({ limitInputPixels: 100_000_000 }).rotate().flatten({ background: "white" })
          .jpeg({ quality: 95, chromaSubsampling: "4:4:4" });
        await pipeline(response.body, encoder, createWriteStream(file, { flags: "wx" }));
        failure = "无法读取原文件，请检查素材库和下载权限";
      } else {
        await pipeline(response.body, createWriteStream(file, { flags: "wx" }));
      }
      if (jpg) jpgCount++;
      files.push(file);
    }
    const urls = files.map(file => pathToFileURL(file).href).join("\r\n");
    const png = image && files.length === 1 ? await imagePixels(files[0]).catch(() => null) : null;
    failure = "无法写入系统剪贴板，请重试";
    await clipboard.write([new ClipboardItem({
      "text/uri-list": urls,
      ...(png ? { "image/png": png } : {}),
    })]);
    return { count: files.length, pixels: Boolean(png), jpgCount };
  } catch {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return { error: failure };
  }
}
