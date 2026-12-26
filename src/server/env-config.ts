import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export function parseEnvKeys(envPath = resolve(".env")): Record<string, string> {
  const result: Record<string, string> = {};
  if (!existsSync(envPath)) return result;
  try {
    const raw = readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
      ) {
        value = value.slice(1, -1);
      }
      result[key] = value;
    }
  } catch {
    // Ignore transient unreadable .env files and return what was parsed.
  }
  return result;
}

function formatEnvValue(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("配置值不能包含换行符");
  if (/[\s#]/.test(value)) return `'${value.replace(/'/g, "")}'`;
  return value;
}

export async function updateEnvKeys(
  updates: Record<string, string>,
  envPath = resolve(".env"),
): Promise<void> {
  for (const key of Object.keys(updates)) {
    if (!/^[A-Z0-9_]+$/.test(key)) throw new Error(`无效的配置键名：${key}`);
  }

  let eol = "\n";
  let lines: string[] = [];
  if (existsSync(envPath)) {
    const existing = readFileSync(envPath, "utf8");
    if (existing.includes("\r\n")) eol = "\r\n";
    lines = existing.split(/\r?\n/);
  }

  const remaining = new Map(Object.entries(updates));
  const updated = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return line;
    const key = trimmed.slice(0, eq).trim();
    if (!remaining.has(key)) return line;
    const nextValue = remaining.get(key)!;
    remaining.delete(key);
    return `${key}=${formatEnvValue(nextValue)}`;
  });

  if (remaining.size > 0) {
    while (updated.length > 0 && updated[updated.length - 1] === "") {
      updated.pop();
    }
    for (const [key, value] of remaining.entries()) {
      updated.push(`${key}=${formatEnvValue(value)}`);
    }
    updated.push("");
  }

  await mkdir(dirname(envPath), { recursive: true });
  const tmpPath = resolve(dirname(envPath), `.env.${randomUUID()}.tmp`);
  await writeFile(tmpPath, updated.join(eol), { encoding: "utf8", mode: 0o600 });
  await rename(tmpPath, envPath);
}
