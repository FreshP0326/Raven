import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";

if (process.platform !== "linux" && process.platform !== "darwin") {
  throw new Error("请在 Linux 或 macOS 上使用 scripts/unix/package.mjs");
}
const majorNode = Number(process.versions.node.split(".")[0]);
if (!Number.isInteger(majorNode) || majorNode < 24) {
  throw new Error("请使用 Node.js 24 或更高版本构建");
}

const isMac = process.platform === "darwin";
const arch = process.arch;
const root = resolve(import.meta.dirname, "../..");
process.chdir(root);
const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const pkg = require("../../package.json");
const { version } = pkg;
if (!/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(version)) {
  throw new Error("版本格式应为 X.Y.Z 或 X.Y.Z-rc.N");
}

const output = resolve("release");
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(tmpdir(), `raven-${process.platform}-`));
const rendererOnlyPackages = [
  "react",
  "react-dom",
  "lucide-react",
  "three",
  "@tanstack/react-virtual",
  "@tanstack/virtual-core",
  "scheduler",
];
const sqliteNative = "better-sqlite3/build/Release/better_sqlite3.node";
const scriptNames = [
  "raven-maintenance.mjs",
  "raven-clipboard.mjs",
  "raven-open-original.mjs",
  "raven-desktop-links.mjs",
  "raven-desktop.mjs",
  "raven-desktop-preload.cjs",
  "raven-service.mjs",
  "needs-build.mjs",
  "splash",
  "unix/main.mjs",
  "unix/settings.mjs",
];

const run = (exe, args, cwd = root) => execFileSync(exe, args, { cwd, stdio: "inherit" });
const runAsync = async (exe, args, cwd = root) => {
  const { stdout, stderr } = await execFileAsync(exe, args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
};
const hashFile = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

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

async function prepareProdDependencies(appDir) {
  const modules = join(appDir, "node_modules");
  await Promise.all([
    cp("package.json", join(appDir, "package.json")),
    cp("pnpm-lock.yaml", join(appDir, "pnpm-lock.yaml")),
  ]);
  const pnpmArgs = ["install", "--prod", "--frozen-lockfile", "--config.node-linker=hoisted", "--ignore-scripts"];
  if (process.env.npm_execpath) {
    await runAsync(process.execPath, [process.env.npm_execpath, ...pnpmArgs], appDir);
  } else {
    await runAsync("pnpm", pnpmArgs, appDir);
  }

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
  const sqliteSrc = join(root, "node_modules", sqliteNative);
  if (!existsSync(sqliteSrc)) {
    throw new Error(`未找到已编译的 ${sqliteNative}，请先运行 pnpm install / pnpm rebuild better-sqlite3`);
  }
  await cp(sqliteSrc, join(modules, sqliteNative));
  return collectedLicenses;
}

function escapePlist(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function setPlistString(xml, key, value) {
  const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)([^<]*)(</string>)`);
  const escaped = escapePlist(value);
  if (pattern.test(xml)) {
    return xml.replace(pattern, `$1${escaped}$3`);
  }
  return xml.replace("</dict>", `  <key>${key}</key>\n  <string>${escaped}</string>\n</dict>`);
}

function hasCommand(command) {
  try {
    execFileSync("which", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function generateMacIcon(svgBuffer, resourcesDir) {
  if (!hasCommand("iconutil")) return false;
  const iconset = join(stage, "Raven.iconset");
  mkdirSync(iconset, { recursive: true });
  const specs = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ];
  await Promise.all(specs.map(([filename, size]) =>
    sharp(svgBuffer).resize(size, size).png().toFile(join(iconset, filename)),
  ));
  try {
    run("iconutil", ["-c", "icns", iconset, "-o", join(resourcesDir, "Raven.icns")]);
    return true;
  } catch (error) {
    console.warn("跳过 Raven.icns 生成：", error instanceof Error ? error.message : String(error));
    return false;
  }
}

function writeLinuxDesktopInstaller(bundleDir) {
  const script = `#!/bin/sh
set -eu
APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DATA_HOME="\${XDG_DATA_HOME:-$HOME/.local/share}"
DESKTOP_DIR="$DATA_HOME/applications"
mkdir -p "$DESKTOP_DIR"
cat > "$DESKTOP_DIR/raven.desktop" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=Raven
Comment=Raven local media library
Exec="$APP_DIR/Raven"
Path=$APP_DIR
Icon=$APP_DIR/resources/raven.png
Terminal=false
Categories=Graphics;Viewer;
EOF
chmod 0644 "$DESKTOP_DIR/raven.desktop"
echo "Installed launcher to $DESKTOP_DIR/raven.desktop"
`;
  const target = join(bundleDir, "install-desktop.sh");
  writeFileSync(target, script, { encoding: "utf8", mode: 0o755 });
  chmodSync(target, 0o755);
}

try {
  const electron = require("electron");
  const svgBuffer = readFileSync(join(root, "src/client/public/favicon.svg"));
  const bundleName = isMac ? "Raven.app" : "Raven";
  const bundleDir = join(stage, bundleName);
  const resourcesDir = isMac ? join(bundleDir, "Contents", "Resources") : join(bundleDir, "resources");
  const appDir = join(resourcesDir, "app");
  const licensesDir = join(resourcesDir, "licenses");
  mkdirSync(appDir, { recursive: true });
  mkdirSync(licensesDir, { recursive: true });

  process.env.VITE_NATIVE_NOTICES = "0";

  const copyElectron = async () => {
    if (isMac) {
      const electronApp = resolve(dirname(electron), "../..");
      await cp(electronApp, bundleDir, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (path) => !path.endsWith("default_app.asar"),
      });
      const plistPath = join(bundleDir, "Contents", "Info.plist");
      let plist = readFileSync(plistPath, "utf8");
      plist = setPlistString(plist, "CFBundleName", "Raven");
      plist = setPlistString(plist, "CFBundleDisplayName", "Raven");
      plist = setPlistString(plist, "CFBundleIdentifier", "com.raven.desktop");
      plist = setPlistString(plist, "CFBundleShortVersionString", version);
      plist = setPlistString(plist, "CFBundleVersion", version);
      const hasIcon = await generateMacIcon(svgBuffer, resourcesDir);
      if (hasIcon) plist = setPlistString(plist, "CFBundleIconFile", "Raven");
      writeFileSync(plistPath, plist, "utf8");
    } else {
      const electronDist = dirname(electron);
      await cp(electronDist, bundleDir, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (path) => !path.endsWith("default_app.asar") && path !== electron,
      });
      const ravenBin = join(bundleDir, "raven-bin");
      await cp(electron, ravenBin);
      chmodSync(ravenBin, 0o755);
      const launcherScript = `#!/bin/sh
set -eu
unset ELECTRON_RUN_AS_NODE
APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export RAVEN_AUTOSTART_EXEC="$APP_DIR/Raven"
if [ "\${RAVEN_ELECTRON_NO_SANDBOX:-}" = "1" ]; then
  exec "$APP_DIR/raven-bin" --no-sandbox "$@"
fi
exec "$APP_DIR/raven-bin" "$@"
`;
      const ravenWrapper = join(bundleDir, "Raven");
      writeFileSync(ravenWrapper, launcherScript, { encoding: "utf8", mode: 0o755 });
      chmodSync(ravenWrapper, 0o755);
      const sandboxBin = join(bundleDir, "chrome-sandbox");
      if (existsSync(sandboxBin)) {
        const mode = statSync(sandboxBin).mode;
        chmodSync(sandboxBin, mode);
      }
      await sharp(svgBuffer).resize(256, 256).png().toFile(join(resourcesDir, "raven.png"));
      writeLinuxDesktopInstaller(bundleDir);
    }
  };

  const bundledNode = join(resourcesDir, "node");
  const [, , , , , collectedLicenses] = await Promise.all([
    copyElectron(),
    Promise.all([
      cp("LICENSE", join(isMac ? resourcesDir : bundleDir, "LICENSE-project.txt")),
      cp("docs/licenses", licensesDir, { recursive: true }),
      cp("docs/redistribution.html", join(resourcesDir, "redistribution.html")),
      cp(process.execPath, bundledNode).then(() => chmodSync(bundledNode, 0o755)),
    ]),
    Promise.all(scriptNames.map((name) => cp(join("scripts", name), join(appDir, "scripts", name), { recursive: true }))),
    runAsync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", join(appDir, "dist-client")]),
    runAsync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.server.json", "--outDir", join(appDir, "dist-server"), "--sourceMap", "false"]),
    prepareProdDependencies(appDir),
  ]);

  for (const item of collectedLicenses) {
    await cp(item.src, join(licensesDir, item.name, item.file));
  }

  // Verify bundled native modules and isolated entry lifecycle using the bundled Node binary.
  run(bundledNode, ["-e", "require('sharp');require('@napi-rs/canvas');new (require('better-sqlite3'))(':memory:').close()"], appDir);
  writeFileSync(
    join(appDir, "package.json"),
    JSON.stringify({ name: "raven", productName: "Raven", version, type: "module", main: "scripts/unix/main.mjs" }, null, 2) + "\n",
  );
  rmSync(join(appDir, "pnpm-lock.yaml"), { force: true });

  const verify = join(appDir, "scripts", "verify-entry-modes.mjs");
  await cp("scripts/verify-entry-modes.mjs", verify);
  run(bundledNode, [verify], appDir);
  rmSync(verify);

  for (const rel of ["dist-client/index.html", "dist-client/font-licenses.txt", "scripts/unix/main.mjs", "scripts/raven-desktop-links.mjs", "dist-server/index.js"]) {
    if (!existsSync(join(appDir, rel))) throw new Error("安装包缺少 " + rel);
  }

  if (isMac && hasCommand("codesign")) {
    try {
      run("codesign", ["--force", "--deep", "--sign", "-", bundleDir]);
    } catch (error) {
      console.warn("ad-hoc 签名跳过：", error instanceof Error ? error.message : String(error));
    }
  }

  const label = isMac ? `Raven-${version}-macos-${arch}` : `Raven-${version}-linux-${arch}`;
  const archiveName = `${label}.tar.gz`;
  const tempArchive = join(stage, archiveName);
  run("tar", ["-czf", tempArchive, "-C", stage, bundleName]);
  const finalArchive = join(output, archiveName);
  const tmpDest = `${finalArchive}.${process.pid}.tmp`;
  await cp(tempArchive, tmpDest);
  renameSync(tmpDest, finalArchive);
  writeFileSync(`${finalArchive}.sha256`, `${hashFile(finalArchive)}  ${archiveName}\n`);
  console.log(finalArchive);

  if (isMac && hasCommand("hdiutil")) {
    const dmgName = `${label}.dmg`;
    const dmgRoot = join(stage, "dmg-root");
    mkdirSync(dmgRoot, { recursive: true });
    await cp(bundleDir, join(dmgRoot, bundleName), { recursive: true, verbatimSymlinks: true });
    const tempDmg = join(stage, dmgName);
    try {
      run("hdiutil", ["create", "-volname", "Raven", "-srcfolder", dmgRoot, "-ov", "-format", "UDZO", tempDmg]);
      const finalDmg = join(output, dmgName);
      await cp(tempDmg, finalDmg);
      writeFileSync(`${finalDmg}.sha256`, `${hashFile(finalDmg)}  ${dmgName}\n`);
      console.log(finalDmg);
    } catch (error) {
      console.warn("DMG 生成跳过，已保留 tar.gz：", error instanceof Error ? error.message : String(error));
    }
  }
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
}
