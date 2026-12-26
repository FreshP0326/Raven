import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "node_modules", ".cache", "raven-typecheck");
const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");
const tsVersion = JSON.parse(readFileSync(require.resolve("typescript/package.json"), "utf8")).version;
const force = process.argv.includes("--force") || Boolean(process.env.CI);

const scriptTargets = [
  "scripts/raven-service.mjs",
  "scripts/raven-cli.mjs",
  "scripts/raven-desktop-launcher.mjs",
  "scripts/raven-desktop-links.mjs",
  "scripts/raven-desktop.mjs",
  "scripts/raven-desktop-preload.cjs",
  "scripts/verify-entry-modes.mjs",
  "scripts/unix/settings.mjs",
  "scripts/unix/main.mjs",
];

const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts"]);

function collectSourceFiles(relDir) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return [];
  const results = [];
  const stack = [absDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith(".d.ts")) {
        results.push(fullPath);
        continue;
      }
      const dot = lower.lastIndexOf(".");
      if (dot >= 0 && sourceExtensions.has(lower.slice(dot))) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function fingerprint(files) {
  const hash = createHash("sha256");
  hash.update(`node:${process.version}\nts:${tsVersion}\n`);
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

function runTsc(name, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [tscBin, ...args], {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", (error) => {
      console.error(`[typecheck:${name}] failed to spawn tsc:`, error);
      resolvePromise(1);
    });
    child.once("exit", (code, signal) => {
      if (signal) resolvePromise(1);
      else resolvePromise(code ?? 1);
    });
  });
}

const sharedInputs = ["package.json", "pnpm-lock.yaml"];
const serverFiles = collectSourceFiles("src/server");
const clientFiles = collectSourceFiles("src/client");

const checks = [
  {
    name: "client",
    buildInfo: join(cacheDir, "client.tsbuildinfo"),
    stampFile: join(cacheDir, "client.stamp"),
    inputs: [...sharedInputs, "tsconfig.json", "vite.config.ts", ...clientFiles, ...serverFiles],
    args: (buildInfo) => ["--noEmit", "-p", "tsconfig.json", "--incremental", "--tsBuildInfoFile", buildInfo],
  },
  {
    name: "server",
    buildInfo: join(cacheDir, "server.tsbuildinfo"),
    stampFile: join(cacheDir, "server.stamp"),
    inputs: [...sharedInputs, "tsconfig.server.json", ...serverFiles],
    args: (buildInfo) => ["--noEmit", "-p", "tsconfig.server.json", "--incremental", "--tsBuildInfoFile", buildInfo],
  },
  {
    name: "scripts",
    buildInfo: join(cacheDir, "scripts.tsbuildinfo"),
    stampFile: join(cacheDir, "scripts.stamp"),
    inputs: [...sharedInputs, "scripts/raven-maintenance.mjs", ...scriptTargets],
    args: (buildInfo) => [
      "--noEmit",
      "--incremental",
      "--tsBuildInfoFile",
      buildInfo,
      "--allowJs",
      "--checkJs",
      "--strict",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--types",
      "node",
      ...scriptTargets,
    ],
  },
];

mkdirSync(cacheDir, { recursive: true });

const pending = [];
for (const check of checks) {
  const currentHash = fingerprint(check.inputs);
  const previousHash = existsSync(check.stampFile) ? readFileSync(check.stampFile, "utf8").trim() : "";
  if (!force && existsSync(check.buildInfo) && previousHash === currentHash) {
    continue;
  }
  if (force) {
    rmSync(check.buildInfo, { force: true });
    rmSync(check.stampFile, { force: true });
  }
  pending.push({ ...check, currentHash });
}

if (pending.length === 0) {
  process.exit(0);
}

const results = await Promise.all(
  pending.map(async (check) => {
    const code = await runTsc(check.name, check.args(check.buildInfo));
    if (code === 0) {
      writeFileSync(check.stampFile, `${check.currentHash}\n`, "utf8");
    } else {
      rmSync(check.stampFile, { force: true });
    }
    return code;
  }),
);

if (results.some((code) => code !== 0)) {
  process.exitCode = 1;
}
