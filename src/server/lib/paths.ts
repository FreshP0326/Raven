import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { previewCapabilityFor } from "../media-types.js";
export { mimeForExtension } from "../media-types.js";

export function isImageExtension(ext: string): boolean {
  return previewCapabilityFor(ext) === "native-image";
}

export function safeRelativePath(root: string, candidate: string): string | null {
  const absolute = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate);
  const rel = relative(resolve(root), absolute);
  if (!rel || rel === ".") return null;
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel;
}

export async function resolveInsideRoot(root: string, candidate: string, knownRootReal?: string): Promise<string> {
  const rel = safeRelativePath(root, candidate);
  if (!rel) throw new Error("非法文件路径");
  const rootReal = knownRootReal ?? await realpath(root);
  const target = resolve(root, rel);
  const targetReal = await realpath(target);
  const verified = relative(rootReal, targetReal);
  if (verified === ".." || verified.startsWith(`..${sep}`) || isAbsolute(verified)) {
    throw new Error("文件路径超出素材库范围");
  }
  const info = await stat(targetReal);
  if (!info.isFile()) throw new Error("目标不是文件");
  return targetReal;
}
