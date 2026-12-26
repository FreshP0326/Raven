import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";

export const MIN_SERVER_PORT = 1024;
export const MAX_SERVER_PORT = 65535;
export const DEFAULT_SERVER_PORT = 4177;

export function parseValidPort(raw: unknown): number | null {
  const num = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isInteger(num) || num < MIN_SERVER_PORT || num > MAX_SERVER_PORT) {
    return null;
  }
  return num;
}

export function readConfiguredPort(envPath = resolve(".env"), fallbackPort = DEFAULT_SERVER_PORT): number {
  if (!existsSync(envPath)) return fallbackPort;
  try {
    const raw = readFileSync(envPath, "utf8");
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = /^PORT\s*=\s*(.+)$/.exec(trimmed);
      if (!match) continue;
      const cleaned = match[1].trim().replace(/^["']|["']$/g, "");
      const parsed = parseValidPort(cleaned);
      if (parsed !== null) return parsed;
    }
  } catch {
    // Fall back cleanly if .env is temporarily unreadable
  }
  return fallbackPort;
}

export async function writeConfiguredPort(port: number, envPath = resolve(".env")): Promise<void> {
  const valid = parseValidPort(port);
  if (valid === null) {
    throw new Error(`端口号必须是 ${MIN_SERVER_PORT} 到 ${MAX_SERVER_PORT} 之间的整数`);
  }

  let eol = "\n";
  let lines: string[] = [];
  if (existsSync(envPath)) {
    const existing = readFileSync(envPath, "utf8");
    if (existing.includes("\r\n")) eol = "\r\n";
    lines = existing.split(/\r?\n/);
  }

  let replaced = false;
  const updated = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    if (/^PORT\s*=/.test(trimmed)) {
      replaced = true;
      return `PORT=${valid}`;
    }
    return line;
  });

  if (!replaced) {
    while (updated.length > 0 && updated[updated.length - 1] === "") {
      updated.pop();
    }
    updated.push(`PORT=${valid}`, "");
  }

  const nextContent = updated.join(eol);
  const tmpPath = resolve(dirname(envPath), `.env.${randomUUID()}.tmp`);
  await writeFile(tmpPath, nextContent, "utf8");
  await rename(tmpPath, envPath);
}

export function probePortAvailable(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const tester = createServer();
    let settled = false;
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      resolvePromise(available);
    };
    tester.once("error", () => {
      finish(false);
    });
    tester.once("listening", () => {
      tester.close(() => finish(true));
    });
    try {
      tester.listen(port, host);
    } catch {
      finish(false);
    }
  });
}
