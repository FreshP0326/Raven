import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { innoSigningArgs, signFile, signingConfig } from "./signing.mjs";

if (process.platform !== "win32" || process.arch !== "x64" || !process.version.startsWith("v24.")) {
  throw new Error("请在 Windows x64 上使用 Node.js 24 构建");
}
const root = resolve(import.meta.dirname, "../..");
process.chdir(root);
const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const iscc = [process.env.ISCC_PATH, ...[process.env.LOCALAPPDATA + "/Programs", process.env["ProgramFiles(x86)"], process.env.ProgramFiles]
  .filter(Boolean).map(dir => join(dir, "Inno Setup 6", "ISCC.exe"))].find(path => path && existsSync(path));
if (!iscc || !process.env.npm_execpath) throw new Error("请安装 Inno Setup 6.5+ 并使用 pnpm package:win");
const pkg = require("../../package.json");
const { version } = pkg;
const parts = /^(\d+\.\d+\.\d+)(?:-rc\.(\d+))?$/.exec(version);
if (!parts || Number(parts[2]) >= 65535) throw new Error("版本格式应为 X.Y.Z 或 X.Y.Z-rc.N");
// Windows file versions are numeric. Reserve the highest revision for stable builds.
const fileVersion = parts[1] + "." + (parts[2] ?? "65535");
const signing = signingConfig(process.env);
if (!signing) console.warn("未指定正式证书，将生成未签名安装包。");
const useDepsCache = !process.env.CI && !process.argv.includes("--no-cache");
const output = resolve("release");
const cache = resolve(".audit/windows");
mkdirSync(cache, { recursive: true });
mkdirSync(output, { recursive: true });
// Keep staged module resolution independent of the checkout's node_modules.
const stage = mkdtempSync(join(tmpdir(), "raven-win-"));
const image = join(stage, "image");
const resources = join(image, "resources");
const app = join(resources, "app");
mkdirSync(app, { recursive: true });
mkdirSync(join(resources, "licenses"), { recursive: true });

const run = (exe, args, cwd = root) => execFileSync(exe, args, { cwd, stdio: "inherit", windowsHide: true });
const runAsync = async (exe, args, cwd = root) => {
  const { stdout, stderr } = await execFileAsync(exe, args, {
    cwd,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
};
const nodeAsync = (...args) => runAsync(process.execPath, args);
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");

// Check both narrow and wide Windows paths, including unaligned UTF-16 strings.
function checkCanvasPaths(path) {
  const bytes = readFileSync(path);
  const local = /[a-z]:[\\/]users[\\/]|[\\/]\.audit[\\/]/i;
  if (local.test(bytes.toString("latin1")) || local.test(bytes.toString("utf16le")) ||
      local.test(bytes.toString("utf16le", 1))) {
    throw new Error("Canvas 残留本机编译路径，请按 native-build.html 重新构建");
  }
}

function installNativeBundle(modules, bundle) {
  const manifest = require("../../docs/native-manifest.json");
  if (manifest.version !== version) throw new Error("原生组件清单版本不匹配");
  const canvas = "skia.win32-x64-msvc.node";
  const canvasDir = join(modules, "@napi-rs/canvas-win32-x64-msvc");
  // Skia loads Unicode data lazily on the first text layout.
  if (hash(join(canvasDir, "icudtl.dat")) !== "9ae98c06cbb0ea43c5cd6b5725310c008c65e46072421a1118cb88e1de9a8b92") {
    throw new Error("Skia ICU 数据与 skia-634e9702 不匹配");
  }
  const source = "Raven-" + version + "-native-sources.zip";
  for (const file of [canvas, source, "native-notices.txt", "COPYRIGHT-library.html", "native-build.html"]) {
    const input = join(bundle, file);
    if (hash(input) !== manifest.files[file]) throw new Error("原生材料校验失败 " + file);
    if (file === canvas) {
      const staged = join(canvasDir, file);
      cpSync(input, staged);
      checkCanvasPaths(staged);
    } else if (file !== source) cpSync(input, join(resources, file));
  }
  for (const file of ["libvips-42.dll", "libvips-cpp-8.17.3.dll", "sharp-win32-x64.node"]) {
    if (hash(join(modules, "@img/sharp-win32-x64/lib", file)) !== manifest.files[file]) {
      throw new Error("sharp 原生组件校验失败 " + file);
    }
  }
  cpSync("docs/native-manifest.json", join(resources, "native-manifest.json"));
}

async function download(name, url) {
  const path = join(cache, name);
  if (!existsSync(path)) await runAsync("curl.exe", ["-fsSL", "--retry", "2", "--remove-on-error", url, "-o", path]);
  return path;
}

const rendererOnlyPackages = ["react", "react-dom", "lucide-react", "three", "@tanstack/react-virtual", "@tanstack/virtual-core", "scheduler"];
const sqliteNative = "better-sqlite3/build/Release/better_sqlite3.node";

function computeProdDepsKey() {
  const sqliteStat = statSync(join(root, "node_modules", sqliteNative));
  const h = createHash("sha256");
  h.update(readFileSync("pnpm-lock.yaml"));
  h.update("\0");
  h.update(JSON.stringify(pkg.dependencies ?? {}));
  h.update("\0");
  h.update(readFileSync("docs/windows-dependencies.json"));
  h.update(`\0${process.version}\0${process.arch}\0${sqliteStat.size}\0${sqliteStat.mtimeMs}`);
  return h.digest("hex").slice(0, 16);
}

function pruneOldProdDepsCaches(keepName) {
  for (const entry of readdirSync(cache, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith("prod-deps-") && entry.name !== keepName) {
      rmSync(join(cache, entry.name), { recursive: true, force: true });
    }
  }
}

// Only visit package roots in the disposable, hoisted production install.
function stripDevelopmentFiles(modules) {
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(modules, entry.name);
    if (entry.name.startsWith("@")) {
      stripDevelopmentFiles(dir);
      continue;
    }
    if (!existsSync(join(dir, "package.json"))) continue;
    for (const folder of ["test", "tests", "__tests__", "fixtures", "examples", "docs", "benchmarks", ".github"]) {
      rmSync(join(dir, folder), { recursive: true, force: true });
    }
    if (existsSync(join(dir, "node_modules"))) stripDevelopmentFiles(join(dir, "node_modules"));
  }
}

function verifyDependencyLicenses(modules) {
  const expected = new Set(require("../../docs/windows-dependencies.json")
    .flatMap(entry => entry.versions.map(v => entry.name + "@" + v)));
  const found = new Set();
  function inventory(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.name.startsWith("@")) { inventory(path); continue; }
      const manifest = join(path, "package.json");
      if (existsSync(manifest)) {
        const manifestPkg = JSON.parse(readFileSync(manifest, "utf8"));
        found.add(manifestPkg.name + "@" + manifestPkg.version);
      }
      if (existsSync(join(path, "node_modules"))) inventory(join(path, "node_modules"));
    }
  }
  inventory(modules);
  const changed = [...expected.symmetricDifference(found)];
  if (changed.length) throw new Error("请复核生产依赖许可差异 " + changed.join(", "));
  console.log("生产依赖许可清单已核对", found.size);
}

async function prepareProdDependencies() {
  const modules = join(app, "node_modules");
  const cacheName = "prod-deps-" + computeProdDepsKey();
  const cacheDir = join(cache, cacheName);
  const marker = join(cacheDir, ".verified");

  if (useDepsCache && existsSync(marker) && existsSync(join(cacheDir, "node_modules"))) {
    await cp(join(cacheDir, "node_modules"), modules, { recursive: true });
    console.log("已复用生产依赖缓存", cacheName);
    const cachedLicenses = join(cacheDir, "licenses");
    return { cachedLicensesDir: existsSync(cachedLicenses) ? cachedLicenses : null, collectedLicenses: [] };
  }

  await Promise.all([
    cp("package.json", join(app, "package.json")),
    cp("pnpm-lock.yaml", join(app, "pnpm-lock.yaml")),
  ]);
  await runAsync(
    process.execPath,
    [process.env.npm_execpath, "install", "--prod", "--frozen-lockfile", "--config.node-linker=hoisted", "--ignore-scripts"],
    app,
  );
  verifyDependencyLicenses(modules);

  // Vite already bundles these renderer-only packages. Retain their notices before deleting them.
  const collectedLicenses = [];
  const tempLicensesDir = join(stage, "renderer-licenses");
  for (const name of rendererOnlyPackages) {
    const dir = join(modules, name);
    if (!existsSync(dir)) continue;
    for (const file of ["LICENSE", "LICENSE.md", "LICENSE.txt"]) {
      const src = join(dir, file);
      if (existsSync(src)) {
        const stagedLicense = join(tempLicensesDir, name, file);
        collectedLicenses.push({ name, file, src: stagedLicense });
        await cp(src, stagedLicense);
      }
    }
    rmSync(dir, { recursive: true });
  }
  stripDevelopmentFiles(modules);
  await cp(join("node_modules", sqliteNative), join(modules, sqliteNative));

  if (useDepsCache) {
    const tmpCache = `${cacheDir}.${process.pid}.tmp`;
    rmSync(tmpCache, { recursive: true, force: true });
    mkdirSync(tmpCache, { recursive: true });
    try {
      await cp(modules, join(tmpCache, "node_modules"), { recursive: true });
      const tmpLicenses = join(tmpCache, "licenses");
      for (const item of collectedLicenses) {
        await cp(item.src, join(tmpLicenses, item.name, item.file));
      }
      writeFileSync(join(tmpCache, ".verified"), cacheName + "\n");
      if (!existsSync(cacheDir)) {
        renameSync(tmpCache, cacheDir);
      }
      pruneOldProdDepsCaches(cacheName);
    } finally {
      rmSync(tmpCache, { recursive: true, force: true });
    }
  }
  return { cachedLicensesDir: null, collectedLicenses };
}

// Reuse the Raven mark for the installer and Windows shortcuts.
async function makeIcon() {
  const svg = readFileSync(join(root, "src/client/public/favicon.svg"), "utf8");
  const sizes = [16, 32, 48, 64, 256];
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  const parts = [header];
  let offset = header.length;
  const pngs = await Promise.all(sizes.map(size => sharp(Buffer.from(svg)).resize(size).png().toBuffer()));
  for (const [i, size] of sizes.entries()) {
    const png = pngs[i];
    const pos = 6 + i * 16;
    header[pos] = header[pos + 1] = size % 256;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(png.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    parts.push(png);
    offset += png.length;
  }
  writeFileSync(join(image, "Raven.ico"), Buffer.concat(parts));
}

try {
  const electron = require("electron");
  const scriptNames = ["raven-maintenance.mjs", "raven-clipboard.mjs", "raven-open-original.mjs", "raven-site-login.mjs", "pixiv-gallery.py", "gallery_local.py", "raven-desktop-links.mjs", "raven-desktop.mjs", "raven-desktop-preload.cjs", "raven-service.mjs", "win-proc-cmdline.vbs", "needs-build.mjs", "splash", "windows/main.mjs", "windows/verify-user.ps1", "windows/settings.mjs"];

  process.env.VITE_NATIVE_NOTICES = process.env.RAVEN_NATIVE_BUNDLE ? "1" : "0";
  // Phase A: run independent downloads, asset copies, builds, and prod dependency staging in parallel.
  const [language, license, , , , , , , depsResult] = await Promise.all([
    download("zh-1ff90ac.isl", "https://raw.githubusercontent.com/kira-96/Inno-Setup-Chinese-Simplified-Translation/1ff90acc4ed4aee82b1cda43253243deee3daed4/ChineseSimplified.isl")
      .then(path => {
        if (hash(path) !== "bf0751fa176569c6faa2f6e17ed2734617bef325d5cc06eae030fdd0258ee778") throw new Error("语言文件校验失败");
        return path;
      }),
    download("node-" + process.version + ".txt", "https://raw.githubusercontent.com/nodejs/node/" + process.version + "/LICENSE"),
    (async () => {
      await Promise.all([
        cp(dirname(electron), image, { recursive: true, filter: path => !path.endsWith("default_app.asar") && path !== electron }),
        cp(electron, join(image, "Raven.exe")),
      ]);
      if (signing) signFile(signing, join(image, "Raven.exe"));
    })(),
    makeIcon(),
    Promise.all([
      cp("LICENSE", join(image, "LICENSE-project.txt")),
      cp("docs/licenses", join(resources, "licenses"), { recursive: true }),
      cp(join(dirname(iscc), "license.txt"), join(resources, "licenses/Inno-Setup.txt")),
      cp(join("docs", "windows-dependencies.json"), join(resources, "windows-dependencies.json")),
      cp(join("docs", "redistribution.html"), join(resources, "redistribution.html")),
      cp(process.execPath, join(resources, "node.exe")),
    ]),
    Promise.all(scriptNames.map(name => cp(join("scripts", name), join(app, "scripts", name), { recursive: true }))),
    nodeAsync("node_modules/vite/bin/vite.js", "build", "--outDir", join(app, "dist-client")),
    nodeAsync("node_modules/typescript/bin/tsc", "-p", "tsconfig.server.json", "--outDir", join(app, "dist-server"), "--sourceMap", "false"),
    prepareProdDependencies(),
  ]);

  // Phase B: finalize staged manifest, optional verified native bundle, native smoke test & entry modes, and build installer.
  const licensesOut = join(resources, "licenses");
  if (depsResult.cachedLicensesDir) {
    await cp(depsResult.cachedLicensesDir, licensesOut, { recursive: true });
  } else {
    for (const item of depsResult.collectedLicenses) {
      await cp(item.src, join(licensesOut, item.name, item.file));
    }
  }
  await cp(license, join(resources, "NODE-LICENSE.txt"));
  const modules = join(app, "node_modules");
  if (process.env.RAVEN_NATIVE_BUNDLE) {
    installNativeBundle(modules, resolve(process.env.RAVEN_NATIVE_BUNDLE));
    await cp(join(resources, "native-notices.txt"), join(app, "dist-client/native-notices.txt"));
  }
  run(join(resources, "node.exe"), ["-e", "require('sharp');require('@napi-rs/canvas');new (require('better-sqlite3'))(':memory:').close()"], app);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "raven", productName: "Raven", version, type: "module", main: "scripts/windows/main.mjs" }));
  rmSync(join(app, "pnpm-lock.yaml"), { force: true });
  // Run the isolated entry check against the actual production dependency tree.
  const verify = join(app, "scripts", "verify-entry-modes.mjs");
  await cp("scripts/verify-entry-modes.mjs", verify);
  run(join(resources, "node.exe"), [verify], app);
  rmSync(verify);
  for (const path of ["dist-client/index.html", "dist-client/font-licenses.txt", "scripts/windows/main.mjs", "scripts/raven-desktop-links.mjs", "dist-server/index.js"]) {
    if (!existsSync(join(app, path))) throw new Error("安装包缺少 " + path);
  }
  const name = "Raven-" + version + "-win-x64-Setup";
  run(iscc, ["/Qp", ...(signing ? innoSigningArgs() : []), "/DImage=" + image, "/DLanguageFile=" + language, "/DVersion=" + version, "/DFileVersion=" + fileVersion, "/O" + stage, "/F" + name, "scripts/windows/setup.iss"]);
  const installer = join(output, name + ".exe");
  const built = join(stage, name + ".exe");
  if (signing) run(signing.tool, ["verify", "/pa", "/all", "/tw", "/v", built]);
  await cp(built, installer);
  writeFileSync(installer + ".sha256", hash(installer) + "  " + name + ".exe\n");
  console.log(installer);
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
}
