import { existsSync, readdirSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { previewCapabilityFor } from "../media-types.js";

const darwinCaseSensitivityCache = new Map<number, boolean>();

function flipFirstAsciiLetter(segment: string): string | null {
  const match = /[a-zA-Z]/.exec(segment);
  if (!match || match.index === undefined) return null;
  const ch = match[0];
  const flipped = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
  return segment.slice(0, match.index) + flipped + segment.slice(match.index + 1);
}

/**
 * Detect whether the filesystem holding `targetPath` treats ASCII case as equivalent.
 * Windows is always case-insensitive; Linux/other POSIX is case-sensitive;
 * macOS defaults to case-insensitive APFS unless the volume is case-sensitive.
 */
export function isCaseInsensitivePathSync(targetPath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return true;
  if (platform !== "darwin") return false;
  let current = resolve(targetPath);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
  let currentStat;
  try {
    currentStat = statSync(current);
  } catch {
    return true;
  }
  const cached = darwinCaseSensitivityCache.get(currentStat.dev);
  if (cached !== undefined) return cached;

  let probeDir = current;
  while (true) {
    const parent = dirname(probeDir);
    if (parent === probeDir) return true;
    // A mount point name is looked up on the parent volume.
    if (statSync(parent, { throwIfNoEntry: false })?.dev !== currentStat.dev) {
      try {
        const child = readdirSync(probeDir).find(name => flipFirstAsciiLetter(name));
        if (!child) return false;
        const original = statSync(join(probeDir, child));
        const alternate = statSync(join(probeDir, flipFirstAsciiLetter(child)!));
        return original.dev === alternate.dev && original.ino === alternate.ino;
      } catch {
        return false;
      }
    }
    const segment = probeDir.slice(parent.length).replace(/^[\\/]+/, "");
    const flipped = flipFirstAsciiLetter(segment);
    if (flipped) {
      try {
        const probeStat = statSync(probeDir);
        if (probeStat.dev !== currentStat.dev) return true;
        try {
          const flippedStat = statSync(join(parent, flipped));
          const insensitive = flippedStat.dev === probeStat.dev && flippedStat.ino === probeStat.ino;
          darwinCaseSensitivityCache.set(currentStat.dev, insensitive);
          return insensitive;
        } catch {
          darwinCaseSensitivityCache.set(currentStat.dev, false);
          return false;
        }
      } catch {
        return true;
      }
    }
    probeDir = parent;
  }
}

export function normalizePathForCompareSync(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const abs = resolve(targetPath);
  if (platform === "win32") return abs.toLowerCase();
  if (platform === "darwin") {
    const normalized = abs.normalize("NFC");
    return isCaseInsensitivePathSync(abs, platform) ? normalized.toLowerCase() : normalized;
  }
  return abs;
}

export async function sameResolvedPath(a: string, b: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "win32") {
    try {
      const [statA, statB] = await Promise.all([stat(a), stat(b)]);
      if (statA.ino > 0 && statB.ino > 0) {
        return statA.dev === statB.dev && statA.ino === statB.ino;
      }
    } catch {
      // Fall back to string normalization when either path is not accessible.
    }
  }
  return normalizePathForCompareSync(a, platform) === normalizePathForCompareSync(b, platform);
}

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
