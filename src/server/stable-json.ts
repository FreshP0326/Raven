import { readFile, stat } from "node:fs/promises";

export type StableJsonResult<T> =
  | { state: "ok"; value: T }
  | { state: "missing" }
  | { state: "transient"; error: string };

function errorCode(error: unknown): string | null {
  return error && typeof error === "object" && typeof Reflect.get(error, "code") === "string"
    ? String(Reflect.get(error, "code"))
    : null;
}

export async function readStableJson<T>(path: string, delays = [0, 50, 150, 500]): Promise<StableJsonResult<T>> {
  let lastError = "无法读取 JSON";
  for (const delay of delays) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const before = await stat(path);
      const content = await readFile(path, "utf8");
      const parsed = JSON.parse(content) as T;
      const after = await stat(path);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
        lastError = "文件在读取过程中发生变化";
        continue;
      }
      return { state: "ok", value: parsed };
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing" };
      lastError = error instanceof Error ? error.message : "无法解析 JSON";
    }
  }
  return { state: "transient", error: lastError };
}
