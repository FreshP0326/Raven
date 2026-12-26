#!/usr/bin/env node
// @ts-check
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const electronExecutable = /** @type {string} */ (require("electron"));
const desktopEntry = fileURLToPath(new URL("./raven-desktop.mjs", import.meta.url));
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
/** @type {NodeJS.ProcessEnv} */
const environment = {
  ...process.env,
  RAVEN_LAUNCH_MS: String(Math.round(globalThis.performance.timeOrigin)),
  RAVEN_NODE_PATH: process.env.RAVEN_NODE_PATH || process.execPath,
};
delete environment.ELECTRON_RUN_AS_NODE;

const passThroughArgs = process.argv.slice(2).filter(arg => arg !== "--wait");
const electronArgs = [
  ...(process.platform === "linux" && process.env.RAVEN_ELECTRON_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
  desktopEntry,
  ...passThroughArgs,
];
const detached = !process.argv.includes("--check-sources") && !process.argv.includes("--wait");
const child = spawn(electronExecutable, electronArgs, {
  cwd: projectRoot,
  env: environment,
  detached,
  stdio: detached ? "ignore" : "inherit",
});

function printLinuxSandboxHint() {
  if (process.platform !== "linux") return;
  try {
    const restricted = readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1";
    const sandboxPath = join(dirname(electronExecutable), "chrome-sandbox");
    const info = statSync(sandboxPath);
    const hasSetuidRoot = info.uid === 0 && (info.mode & 0o4000) !== 0;
    if (restricted && !hasSetuidRoot) {
      console.error(
        "提示：当前 Linux 内核启用了 AppArmor 非特权用户命名空间限制，且 chrome-sandbox 未设置 root setuid。" +
        "请为 chrome-sandbox 配置权限（sudo chown root:root && sudo chmod 4755），或在受信任环境设置 RAVEN_ELECTRON_NO_SANDBOX=1 后重试。",
      );
    }
  } catch {
    // Ignore sandbox probe errors.
  }
}

child.once("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
if (detached) child.unref();
else child.once("exit", (code, signal) => {
  const exitCode = code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
  if (exitCode !== 0) printLinuxSandboxHint();
  process.exitCode = exitCode;
});
