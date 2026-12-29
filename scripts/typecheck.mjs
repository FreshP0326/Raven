import { collectFiles, fingerprint, runNodeTool } from "./tool-runner.mjs";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  "scripts/raven-site-login.mjs",
  "scripts/raven-desktop.mjs",
  "scripts/raven-desktop-preload.cjs",
  "scripts/verify-entry-modes.mjs",
  "scripts/unix/settings.mjs",
  "scripts/unix/main.mjs",
];

const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts"]);

const sharedInputs = ["package.json", "pnpm-lock.yaml"];
const serverFiles = collectFiles("src/server", sourceExtensions);
const clientFiles = collectFiles("src/client", sourceExtensions);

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
  const currentHash = fingerprint(`ts:${tsVersion}`, check.inputs);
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
    const code = await runNodeTool(check.name, tscBin, check.args(check.buildInfo));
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
