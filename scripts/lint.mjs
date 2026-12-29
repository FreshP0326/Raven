import { collectFiles, fingerprint, runNodeTool } from "./tool-runner.mjs";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "node_modules", ".cache", "raven-eslint");
const eslintCacheFile = join(cacheDir, ".eslintcache");
const stampFile = join(cacheDir, "lint.stamp");
const eslintBin = join(root, "node_modules", "eslint", "bin", "eslint.js");
const eslintVersion = JSON.parse(readFileSync(join(root, "node_modules", "eslint", "package.json"), "utf8")).version;

const rawArgs = process.argv.slice(2);
const force = rawArgs.includes("--force") || Boolean(process.env.CI);
const passArgs = rawArgs.filter((arg) => arg !== "--force");
const isWholeRepoRun = passArgs.length === 0;
const isCi = Boolean(process.env.CI);

const lintExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

if (isCi) {
  process.exit(await runNodeTool("lint", eslintBin, isWholeRepoRun ? ["."] : passArgs));
}

mkdirSync(cacheDir, { recursive: true });

if (isWholeRepoRun) {
  const inputs = [
    "eslint.config.js",
    "package.json",
    "pnpm-lock.yaml",
    "vite.config.ts",
    "vitest.config.ts",
    ...collectFiles("src", lintExtensions),
    ...collectFiles("tests", lintExtensions),
    ...collectFiles("scripts", lintExtensions),
  ];
  const currentHash = fingerprint(`eslint:${eslintVersion}`, inputs);
  const previousHash = existsSync(stampFile) ? readFileSync(stampFile, "utf8").trim() : "";

  if (!force && existsSync(eslintCacheFile) && previousHash === currentHash) {
    process.exit(0);
  }

  if (force) {
    rmSync(eslintCacheFile, { force: true });
    rmSync(stampFile, { force: true });
  }

  const code = await runNodeTool("lint", eslintBin, [".", "--cache", "--cache-location", eslintCacheFile]);
  if (code === 0) {
    writeFileSync(stampFile, `${currentHash}\n`, "utf8");
  } else {
    rmSync(stampFile, { force: true });
    process.exitCode = code;
  }
} else {
  const code = await runNodeTool("lint", eslintBin, ["--cache", "--cache-location", eslintCacheFile, ...passArgs]);
  if (code !== 0) process.exitCode = code;
}
