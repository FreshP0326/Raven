#!/usr/bin/env node
// @ts-check
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const electronExecutable = /** @type {string} */ (require("electron"));
const desktopEntry = fileURLToPath(new URL("./raven-desktop.mjs", import.meta.url));
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
/** @type {NodeJS.ProcessEnv} */
const environment = { ...process.env, RAVEN_LAUNCH_MS: String(Math.round(globalThis.performance.timeOrigin)) };
delete environment.ELECTRON_RUN_AS_NODE;

const detached = !process.argv.includes("--check-sources") && !process.argv.includes("--wait");
const child = spawn(electronExecutable, [desktopEntry, ...process.argv.slice(2).filter(arg => arg !== "--wait")], {
  cwd: projectRoot,
  env: environment,
  detached,
  stdio: detached ? "ignore" : "inherit",
});

child.once("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});
if (detached) child.unref();
else child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
});
