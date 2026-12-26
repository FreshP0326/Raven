import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

function collectLintInputs(relDir) {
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
      const dot = lower.lastIndexOf(".");
      if (dot >= 0 && lintExtensions.has(lower.slice(dot))) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function fingerprint(files) {
  const hash = createHash("sha256");
  hash.update(`node:${process.version}\neslint:${eslintVersion}\n`);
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

function runEslint(args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [eslintBin, ...args], {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", (error) => {
      console.error("[lint] failed to spawn eslint:", error);
      resolvePromise(1);
    });
    child.once("exit", (code, signal) => {
      if (signal) resolvePromise(1);
      else resolvePromise(code ?? 1);
    });
  });
}

if (isCi) {
  process.exit(await runEslint(isWholeRepoRun ? ["."] : passArgs));
}

mkdirSync(cacheDir, { recursive: true });

if (isWholeRepoRun) {
  const inputs = [
    "eslint.config.js",
    "package.json",
    "pnpm-lock.yaml",
    "vite.config.ts",
    "vitest.config.ts",
    ...collectLintInputs("src"),
    ...collectLintInputs("tests"),
    ...collectLintInputs("scripts"),
  ];
  const currentHash = fingerprint(inputs);
  const previousHash = existsSync(stampFile) ? readFileSync(stampFile, "utf8").trim() : "";

  if (!force && existsSync(eslintCacheFile) && previousHash === currentHash) {
    process.exit(0);
  }

  if (force) {
    rmSync(eslintCacheFile, { force: true });
    rmSync(stampFile, { force: true });
  }

  const code = await runEslint([".", "--cache", "--cache-location", eslintCacheFile]);
  if (code === 0) {
    writeFileSync(stampFile, `${currentHash}\n`, "utf8");
  } else {
    rmSync(stampFile, { force: true });
    process.exitCode = code;
  }
} else {
  const code = await runEslint(["--cache", "--cache-location", eslintCacheFile, ...passArgs]);
  if (code !== 0) process.exitCode = code;
}
