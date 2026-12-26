import { clientDocuments } from "./needs-build.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "node_modules", ".cache", "raven-build");
const clientStampFile = join(cacheDir, "client.stamp");
const serverStampFile = join(cacheDir, "server.stamp");
const serverBuildInfo = join(cacheDir, "server.tsbuildinfo");
const completionFile = join(root, "dist-client", ".raven-build-complete");
const clientOutHtml = join(root, "dist-client", "index.html");
const serverOutEntry = join(root, "dist-server", "index.js");
const serverRoot = resolve(root, "src", "server");
const require = createRequire(import.meta.url);
const viteBin = join(root, "node_modules", "vite", "bin", "vite.js");
const tscBin = join(root, "node_modules", "typescript", "bin", "tsc");
const tsVersion = JSON.parse(readFileSync(require.resolve("typescript/package.json"), "utf8")).version;
const force = process.argv.includes("--force") || Boolean(process.env.CI);

function collectFiles(relDir) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return [];
  const files = [];
  const stack = [absDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  }
  return files;
}

function resolveLocalModule(fromFile, specifier) {
  const raw = resolve(dirname(fromFile), specifier);
  const candidates = [
    raw,
    raw.replace(/\.(m|c)?js$/, ".ts"),
    raw.replace(/\.(m|c)?js$/, ".tsx"),
    raw.replace(/\.(m|c)?js$/, ".mts"),
    raw.replace(/\.(m|c)?js$/, ".cts"),
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.mts`,
    `${raw}.cts`,
    `${raw}.js`,
    `${raw}.mjs`,
    join(raw, "index.ts"),
    join(raw, "index.tsx"),
    join(raw, "index.js"),
  ];
  for (const candidate of candidates) {
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st?.isFile()) return candidate;
  }
  return null;
}

function extractRuntimeRelativeImports(filePath) {
  const source = readFileSync(filePath, "utf8");
  const specifiers = [];

  const staticRe = /^\s*(import|export)\s+([\s\S]*?)\s+from\s+["'](\.\.?\/[^"']+)["']/gm;
  for (const match of source.matchAll(staticRe)) {
    const clause = match[2].trim();
    const spec = match[3];
    if (/^type\s+/.test(clause)) continue;
    const namedOnly = clause.match(/^\{([\s\S]*)\}$/);
    if (namedOnly) {
      const entries = namedOnly[1]
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (entries.length > 0 && entries.every((entry) => /^type\s+/.test(entry))) continue;
    }
    specifiers.push(spec);
  }

  const sideEffectRe = /^\s*import\s+["'](\.\.?\/[^"']+)["']/gm;
  for (const match of source.matchAll(sideEffectRe)) {
    specifiers.push(match[1]);
  }

  const dynamicRe = /\bimport\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g;
  for (const match of source.matchAll(dynamicRe)) {
    specifiers.push(match[1]);
  }

  return specifiers;
}

function collectSharedServerInputs(clientFiles) {
  const visited = new Set();
  const queue = [];

  for (const file of clientFiles) {
    if (!/\.(ts|tsx|mts|cts|js|jsx|mjs)$/.test(file)) continue;
    for (const spec of extractRuntimeRelativeImports(file)) {
      const target = resolveLocalModule(file, spec);
      if (target && target.startsWith(serverRoot + sep) && !visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
  }

  while (queue.length > 0) {
    const current = queue.pop();
    if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(current)) continue;
    for (const spec of extractRuntimeRelativeImports(current)) {
      const target = resolveLocalModule(current, spec);
      if (target && target.startsWith(serverRoot + sep) && !visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
  }

  return [...visited];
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

function runNodeTool(name, bin, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", (error) => {
      console.error(`[build:${name}] failed to spawn:`, error);
      resolvePromise(1);
    });
    child.once("exit", (code, signal) => {
      if (signal) resolvePromise(1);
      else resolvePromise(code ?? 1);
    });
  });
}

mkdirSync(cacheDir, { recursive: true });

const sharedInputs = ["package.json", "pnpm-lock.yaml"];
const clientFiles = collectFiles("src/client");
const serverFiles = collectFiles("src/server");
const sharedServerInputs = collectSharedServerInputs(clientFiles);

const clientHash = fingerprint([...sharedInputs, ...clientDocuments, "vite.config.ts", "tsconfig.json", ...clientFiles, ...sharedServerInputs]);
const serverHash = fingerprint([...sharedInputs, "tsconfig.server.json", ...serverFiles]);

const prevClientHash = existsSync(clientStampFile) ? readFileSync(clientStampFile, "utf8").trim() : "";
const prevServerHash = existsSync(serverStampFile) ? readFileSync(serverStampFile, "utf8").trim() : "";

const needClient =
  force || !existsSync(clientOutHtml) || !existsSync(completionFile) || prevClientHash !== clientHash;
const needServer =
  force || !existsSync(serverOutEntry) || !existsSync(serverBuildInfo) || prevServerHash !== serverHash;

if (!needClient && !needServer) {
  process.exit(0);
}

if (needServer && (force || !existsSync(serverOutEntry))) {
  rmSync(serverBuildInfo, { force: true });
}

if (needClient || needServer) {
  rmSync(completionFile, { force: true });
}

const jobs = [];
if (needClient) {
  jobs.push(
    runNodeTool("client", viteBin, ["build"]).then((code) => ({
      name: "client",
      code,
      stampFile: clientStampFile,
      hash: clientHash,
    })),
  );
}
if (needServer) {
  jobs.push(
    runNodeTool("server", tscBin, [
      "-p",
      "tsconfig.server.json",
      "--incremental",
      "--tsBuildInfoFile",
      serverBuildInfo,
    ]).then((code) => ({
      name: "server",
      code,
      stampFile: serverStampFile,
      hash: serverHash,
    })),
  );
}

const results = await Promise.all(jobs);
let failed = false;
for (const result of results) {
  if (result.code === 0) {
    writeFileSync(result.stampFile, `${result.hash}\n`, "utf8");
  } else {
    failed = true;
    rmSync(result.stampFile, { force: true });
  }
}

if (failed) {
  process.exitCode = 1;
} else {
  const now = new Date();
  for (const output of [clientOutHtml, serverOutEntry]) {
    if (existsSync(output)) utimesSync(output, now, now);
  }
  mkdirSync(dirname(completionFile), { recursive: true });
  writeFileSync(completionFile, "");
}
