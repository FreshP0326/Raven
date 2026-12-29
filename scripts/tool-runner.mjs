import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function collectFiles(relDir, extensions) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return [];
  const files = [];
  const stack = [absDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(fullPath);
      else if (entry.isFile()) {
        const dot = entry.name.lastIndexOf(".");
        if (!extensions || (dot >= 0 && extensions.has(entry.name.slice(dot).toLowerCase()))) files.push(fullPath);
      }
    }
  }
  return files;
}

export function fingerprint(tool, files) {
  const hash = createHash("sha256");
  hash.update(`node:${process.version}\n${tool}\n`);
  const unique = [...new Set(files.map((file) => resolve(root, file)))].sort();
  for (const file of unique) {
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st) {
      hash.update(`MISSING:${file}\n`);
      continue;
    }
    hash.update(`${file}\0${st.size}\0${st.mtimeMs}\n`);
  }
  return hash.digest("hex");
}

export function runNodeTool(name, bin, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", (error) => {
      console.error(`[${name}] failed to spawn:`, error);
      resolvePromise(1);
    });
    child.once("exit", (code, signal) => {
      if (signal) resolvePromise(1);
      else resolvePromise(code ?? 1);
    });
  });
}
